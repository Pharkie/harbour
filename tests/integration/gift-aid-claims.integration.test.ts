import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Refunds go through the real `refundContribution`; only Stripe itself is faked.
vi.mock("stripe", () => {
  class FakeStripe {
    refunds = { create: async () => ({ id: "re_fake" }) };
  }
  return { default: FakeStripe };
});

/**
 * CLAIMING GIFT AID: the Treasurer downloads HMRC's donations schedule for the
 * gifts up to a day, files it through Charities Online, and records the claim
 * as filed. The gifts it covered then stop counting as still to claim, and the
 * next schedule leaves them out. A claim recorded by mistake can be removed,
 * which puts its gifts back.
 */
describe.skipIf(!hasDb)("Gift Aid claims (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let svc: typeof import("../../src/services/gift-aid.js");
  let fmt: typeof import("../../src/lib/format.js");
  let refunds: typeof import("../../src/services/stripe-refunds.js");
  let treasurer: { id: string; role: "treasurer"; roles: ["treasurer"] };
  let maryId: string;

  beforeAll(async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    svc = await import("../../src/services/gift-aid.js");
    fmt = await import("../../src/lib/format.js");
    refunds = await import("../../src/services/stripe-refunds.js");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });
  beforeEach(async () => {
    await resetDb();
    // The settings row may survive the reset; Gift Aid on either way.
    const [settings] = await db.select({ id: schema.appSettings.id }).from(schema.appSettings).limit(1);
    if (settings) {
      await db.update(schema.appSettings).set({ giftAidHmrcReference: "AB12345" }).where(eq(schema.appSettings.id, settings.id));
    } else {
      await db.insert(schema.appSettings).values({
        societyName: "Example Society",
        charityNo: "1234567",
        address: "London",
        contactEmail: "a@example.com",
        journalDefaultAccess: "members",
        emailFromName: "Example Society",
        emailFromEmail: "a@example.com",
        giftAidHmrcReference: "AB12345",
      });
    }
    const [t] = await db.insert(schema.members).values({ email: "tobias.grant@example.org", firstName: "Tobias", lastName: "Grant" }).returning({ id: schema.members.id });
    await grantRoles(t!.id, ["treasurer"]);
    treasurer = { id: t!.id, role: "treasurer", roles: ["treasurer"] };
    const [m] = await db.insert(schema.members).values({ email: "mary.hart@example.org", firstName: "Mary Ann", lastName: "Hart" }).returning({ id: schema.members.id });
    maryId = m!.id;
  });

  // 🛑 LONDON CALENDAR DAYS, NOT 24-HOUR STEPS. The service counts days on the
  // calendar ("up to yesterday"), so the fixture does too: a day 24 hours back
  // is still today for the last hour of the 25-hour day the clocks go back.
  // A gift `n` days back is at noon on that day, far from either midnight;
  // today's is now.
  const today = () => fmt.londonDayKey(new Date());
  const dayKey = (n: number) => fmt.shiftDayKey(today(), -n);
  const daysAgo = (n: number) => (n === 0 ? new Date() : fmt.londonLocalToUtc(`${dayKey(n)}T12:00`));
  const ddmmyy = (n: number) => {
    const [y, m, d] = dayKey(n).split("-");
    return `${d}/${m}/${y!.slice(-2)}`;
  };

  /** A settled gift, declared as given. */
  async function gift(pennies: number, ago: number, who: { name: string; address: string; postcode?: string | null; memberId?: string | null }) {
    const [c] = await db
      .insert(schema.contributions)
      .values({ memberId: who.memberId ?? null, type: "donation", amountPennies: pennies, status: "succeeded", createdAt: daysAgo(ago) })
      .returning({ id: schema.contributions.id });
    const r = await svc.recordDeclaration({ contributionId: c!.id, memberId: who.memberId ?? null, name: who.name, address: who.address, postcode: who.postcode ?? null });
    if (!r.ok) throw new Error(r.reason);
    return c!.id;
  }
  /** The claim as the Treasurer records it: against the schedule just downloaded. */
  const file = async (input: { filedOn: string; upTo: string; hmrcReference?: string }) =>
    svc.fileGiftAidClaim(treasurer, { filedOn: input.filedOn, hmrcReference: input.hmrcReference, scheduleCode: (await svc.giftAidSchedule(treasurer, input.upTo)).code });
  const mary = () => ({ name: "Mary Ann Hart", address: "14 Wrenfold Lane, Ashby Cleeve", postcode: "kx72pl", memberId: maryId });
  const ruth = { name: "Ruth Adebayo", address: "100 Champs Elysees, Paris, France" };

  it("excludes an open dispute from the next claim and restores a win without replaying a stale opening", async () => {
    const { applySettlement } = await import("../../src/services/stripe-settlement.js");
    const id = await gift(2500, 5, mary());
    await db.update(schema.contributions).set({ stripePaymentIntentId: "pi_win" }).where(eq(schema.contributions.id, id));
    const opening = { kind: "record_dispute", disputeId: "du_win", paymentIntentId: "pi_win", amountPennies: 2500, outcome: "open" } as const;
    await applySettlement(opening);
    expect((await svc.giftAidClaimsView(treasurer)).next.donationCount).toBe(0);
    await expect(svc.giftAidSchedule(treasurer, svc.latestClaimableDay())).rejects.toMatchObject({ code: "invalid" });
    await applySettlement({ ...opening, outcome: "won" });
    expect((await applySettlement(opening)).changed).toBe(0);
    expect((await svc.giftAidSchedule(treasurer, svc.latestClaimableDay())).amountPennies).toBe(2500);
  });

  it("accounts for a chargeback once, including a partial loss beside a dashboard refund", async () => {
    const { applySettlement } = await import("../../src/services/stripe-settlement.js");
    const id = await gift(2500, 5, mary());
    await db.update(schema.contributions).set({ stripePaymentIntentId: "pi_lost" }).where(eq(schema.contributions.id, id));
    const loss = { kind: "record_dispute", disputeId: "du_partial", paymentIntentId: "pi_lost", amountPennies: 400, outcome: "lost" } as const;
    // The close may arrive before the open. A replay cannot deduct it twice.
    await applySettlement(loss);
    expect((await applySettlement(loss)).changed).toBe(0);
    expect((await applySettlement({ ...loss, outcome: "open" })).changed).toBe(0);
    await applySettlement({ kind: "record_refund", paymentIntentId: "pi_lost", refundedPennies: 100, refundId: "re_one" });
    expect((await svc.giftAidSchedule(treasurer, svc.latestClaimableDay())).amountPennies).toBe(2000);
    await applySettlement({ ...loss, disputeId: "du_rest", amountPennies: 2000 });
    const [row] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, id));
    expect(row).toMatchObject({ status: "refunded", refundAmountPennies: 2500, stripeRefundId: "re_one" });
    expect((await svc.giftAidClaimsView(treasurer)).next.donationCount).toBe(0);
  });

  it("leaves a gift whose refund is owed or unconfirmed out of a claim until it is settled", async () => {
    const owed = await gift(2500, 5, mary());
    const waiting = await gift(4000, 5, mary());
    await gift(1000, 5, mary());
    await db.update(schema.contributions).set({ refundNote: "Refund FAILED — needs manual attention in Stripe." }).where(eq(schema.contributions.id, owed));
    await db.update(schema.contributions).set({ refundAmountPennies: 500, metadata: { refundUnconfirmed: { "0": 500 } } }).where(eq(schema.contributions.id, waiting));
    expect((await svc.giftAidClaimsView(treasurer)).next).toMatchObject({ donationCount: 1, amountPennies: 1000 });
    expect((await svc.giftAidSchedule(treasurer, svc.latestClaimableDay())).amountPennies).toBe(1000);
    await db.update(schema.contributions).set({ metadata: {} }).where(eq(schema.contributions.id, waiting));
    expect((await svc.giftAidClaimsView(treasurer)).next).toMatchObject({ donationCount: 2, amountPennies: 4500 });
  });

  const auditOf = (action: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action));

  it("exports HMRC's schedule for the gifts up to a day, oldest first, in the spreadsheet's columns", async () => {
    await gift(1000, 5, ruth);
    await gift(2500, 10, mary());
    await gift(4000, 0, mary()); // today's: the next claim's

    const { csv, count, filename } = await svc.giftAidSchedule(treasurer, svc.latestClaimableDay());
    expect(count).toBe(2);
    expect(filename).toMatch(new RegExp(`^gift-aid-schedule-to-${svc.latestClaimableDay()}-[0-9a-f]{8}\\.csv$`));
    expect(csv.split("\n")).toEqual([
      "Item,Title,First name,Last name,House name or number,Postcode,Aggregated donations,Sponsored event,Donation date,Amount",
      `1,,Mary,Hart,14,KX7 2PL,,,${ddmmyy(10)},25.00`,
      `2,,Ruth,Adebayo,"100 Champs Elysees, Paris, France",X,,,${ddmmyy(5)},10.00`,
    ]);
    // Every declarant's name and home address left Harbour: that is a line in Activity.
    const [line] = await auditOf("export.gift_aid_schedule");
    expect(line).toMatchObject({ actorId: treasurer.id, detail: { donationsUpTo: svc.latestClaimableDay(), rows: 2 } });
  });

  it("counts 'yesterday' on London's calendar, either side of both clock changes", () => {
    // 23:30 GMT on 25 October, the 25-hour day: 24 hours earlier is still the 25th.
    expect(svc.latestClaimableDay(new Date("2026-10-25T23:30:00Z"))).toBe("2026-10-24");
    expect(svc.latestClaimableDay(new Date("2026-10-26T00:30:00Z"))).toBe("2026-10-25");
    // 00:30 BST on 29 March, after the 23-hour day.
    expect(svc.latestClaimableDay(new Date("2027-03-28T23:30:00Z"))).toBe("2027-03-28");
  });

  it("refuses a schedule reaching today, and one with nothing in it", async () => {
    await expect(svc.giftAidSchedule(treasurer, svc.latestClaimableDay())).rejects.toMatchObject({ code: "invalid" });
    await gift(2500, 0, mary());
    await expect(svc.giftAidSchedule(treasurer, today())).rejects.toMatchObject({ code: "invalid" });
  });

  it("records a claim as filed: its gifts leave Still to claim, and the next schedule leaves them out", async () => {
    const older = await gift(2500, 10, mary());
    await gift(1000, 5, ruth);

    const claim = await file({ filedOn: dayKey(1), upTo: dayKey(7), hmrcReference: "  " });
    expect(claim).toMatchObject({ filedOn: dayKey(1), coversUpTo: dayKey(7), hmrcReference: null, donationCount: 1, amountPennies: 2500, reclaimPennies: 625 });

    expect(await svc.giftAidTotals(treasurer)).toMatchObject({
      declaredCount: 2,
      claimedCount: 1,
      claimedPennies: 2500,
      unclaimedCount: 1,
      unclaimedPennies: 1000,
      unclaimedReclaimPennies: 250,
    });
    const view = await svc.giftAidClaimsView(treasurer);
    expect(view.claims).toEqual([claim]);
    expect(view.next).toMatchObject({ upTo: svc.latestClaimableDay(), donationCount: 1, amountPennies: 1000, earliestOn: dayKey(5) });
    expect((await svc.giftAidSchedule(treasurer, svc.latestClaimableDay())).count).toBe(1);
    expect(await svc.declarationOn(treasurer, older)).toMatchObject({ claimFiledOn: dayKey(1), claimReference: null });

    const [line] = await auditOf("gift_aid.claim_filed");
    expect(line).toMatchObject({ actorId: treasurer.id, detail: { filedOn: dayKey(1), donations: 1, value: "£25" } });
  });

  it("refuses a schedule reaching today, a claim filed before the last day it covers, or filed in the future", async () => {
    await gift(2500, 10, mary());
    const { code } = await svc.giftAidSchedule(treasurer, dayKey(1));
    const t = today();
    for (const input of [
      { filedOn: dayKey(2) },
      { filedOn: fmt.shiftDayKey(t, 1) },
      { filedOn: "2026-02-30" },
      {},
      { filedOn: dayKey(1), upTo: dayKey(3) },
    ]) {
      await expect(svc.fileGiftAidClaim(treasurer, { ...input, scheduleCode: code }), JSON.stringify(input)).rejects.toMatchObject({ code: "invalid" });
    }
    await expect(svc.giftAidSchedule(treasurer, t)).rejects.toMatchObject({ code: "invalid" });
    expect(await db.select().from(schema.giftAidClaims)).toEqual([]);
  });

  it("won't let two claims take one gift", async () => {
    await gift(2500, 10, mary());
    const input = { filedOn: dayKey(1), hmrcReference: "X1234", scheduleCode: (await svc.giftAidSchedule(treasurer, dayKey(1))).code };
    const [a, b] = await Promise.allSettled([svc.fileGiftAidClaim(treasurer, input), svc.fileGiftAidClaim(treasurer, input)]);
    expect([a.status, b.status].sort()).toEqual(["fulfilled", "rejected"]);
    expect(await db.select().from(schema.giftAidClaims)).toHaveLength(1);
  });

  it("puts a removed claim's gifts back to claim, and keeps a line saying what it was", async () => {
    await gift(2500, 10, mary());
    const claim = await file({ filedOn: dayKey(1), upTo: dayKey(1), hmrcReference: "X1234" });

    await svc.removeGiftAidClaim(treasurer, claim.id);
    const view = await svc.giftAidClaimsView(treasurer);
    expect(view.claims).toEqual([]);
    expect(view.next.donationCount).toBe(1);
    expect((await svc.giftAidTotals(treasurer)).claimedCount).toBe(0);
    const [line] = await auditOf("gift_aid.claim_removed");
    expect(line).toMatchObject({ detail: { filedOn: dayKey(1), hmrcReference: "X1234", donations: 1, value: "£25" } });

    await expect(svc.removeGiftAidClaim(treasurer, claim.id)).rejects.toMatchObject({ code: "not_found" });
  });

  it("keeps what a claim filed when a gift is refunded afterwards", async () => {
    const id = await gift(2000, 10, mary());
    await file({ filedOn: dayKey(1), upTo: dayKey(1) });
    await db.update(schema.contributions).set({ refundAmountPennies: 500 }).where(eq(schema.contributions.id, id));

    expect(await svc.giftAidTotals(treasurer)).toMatchObject({ declaredPennies: 1500, claimedPennies: 2000, unclaimedCount: 0, unclaimedPennies: 0 });
  });

  it("leaves out an unsettled gift and one refunded in full", async () => {
    await gift(2500, 10, mary());
    const [pending] = await db
      .insert(schema.contributions)
      .values({ memberId: maryId, type: "donation", amountPennies: 900, status: "pending", createdAt: daysAgo(9) })
      .returning({ id: schema.contributions.id });
    await svc.recordDeclaration({ contributionId: pending!.id, memberId: maryId, name: "Mary Ann Hart", address: "14 Wrenfold Lane", postcode: "KX7 2PL" });
    const refunded = await gift(700, 8, mary());
    await db.update(schema.contributions).set({ status: "refunded" }).where(eq(schema.contributions.id, refunded));

    expect((await svc.giftAidSchedule(treasurer, svc.latestClaimableDay())).count).toBe(1);
  });

  // RECORDED AS THE SCHEDULE WAS FILED.
  it("records the schedule as it was downloaded, even if a gift on it was refunded before it was recorded", async () => {
    const id = await gift(2500, 10, mary());
    await gift(1000, 5, ruth);
    const filed = await svc.giftAidSchedule(treasurer, dayKey(1)); // what HMRC was sent
    expect(filed).toMatchObject({ count: 2, amountPennies: 3500 });
    await db.update(schema.contributions).set({ refundAmountPennies: 2500 }).where(eq(schema.contributions.id, id));

    // The record is what HMRC holds: two gifts, £35.
    const claim = await svc.fileGiftAidClaim(treasurer, { filedOn: dayKey(1), scheduleCode: filed.code });
    expect(claim).toMatchObject({ donationCount: 2, amountPennies: 3500, coversUpTo: dayKey(1) });
    expect((await svc.giftAidTotals(treasurer)).unclaimedCount).toBe(0);
    expect((await svc.giftAidClaimsView(treasurer)).refundedAfterClaiming).toEqual({ count: 1, refundedPennies: 2500, reclaimPennies: 625 });
  });

  it("records the schedule that was named, not the latest download", async () => {
    const id = await gift(2500, 10, mary());
    await gift(1000, 5, ruth);
    const monday = await svc.giftAidSchedule(treasurer, dayKey(1)); // filed with HMRC
    await db.update(schema.contributions).set({ refundAmountPennies: 2500 }).where(eq(schema.contributions.id, id));
    const wednesday = await svc.giftAidSchedule(treasurer, dayKey(1)); // downloaded again, not filed
    expect(wednesday).toMatchObject({ count: 1, amountPennies: 1000 });
    expect(wednesday.code).not.toBe(monday.code);

    expect(await svc.fileGiftAidClaim(treasurer, { filedOn: dayKey(1), scheduleCode: monday.code })).toMatchObject({ donationCount: 2, amountPennies: 3500 });
  });

  it("records a schedule once, and gives a missing or unknown code its own refusal", async () => {
    await gift(2500, 10, mary());
    const sch = await svc.giftAidSchedule(treasurer, dayKey(1));
    await svc.fileGiftAidClaim(treasurer, { filedOn: dayKey(1), scheduleCode: sch.code });
    await expect(svc.fileGiftAidClaim(treasurer, { filedOn: dayKey(1), scheduleCode: sch.code })).rejects.toMatchObject({ message: expect.stringContaining("already been recorded") });
    for (const scheduleCode of [undefined, ""]) {
      await expect(svc.fileGiftAidClaim(treasurer, { filedOn: dayKey(1), scheduleCode })).rejects.toMatchObject({ message: expect.stringContaining("Say which schedule") });
    }
    await expect(svc.fileGiftAidClaim(treasurer, { filedOn: dayKey(1), scheduleCode: "deadbeef" })).rejects.toMatchObject({ message: expect.stringContaining("No downloaded schedule") });
    expect(await db.select().from(schema.giftAidClaims)).toHaveLength(1);
  });

  it("cuts off on when a gift settled: one paid after the schedule was downloaded is not on it, nor marked filed", async () => {
    // Checkout opened yesterday at noon, paid just now (after the schedule).
    const [c] = await db
      .insert(schema.contributions)
      .values({ memberId: maryId, type: "donation", amountPennies: 3000, status: "pending", createdAt: daysAgo(1) })
      .returning({ id: schema.contributions.id });
    await svc.recordDeclaration({ contributionId: c!.id, memberId: maryId, name: "Mary Ann Hart", address: "14 Wrenfold Lane", postcode: "KX7 2PL" });
    await gift(2500, 10, ruth);
    const schedule = await svc.giftAidSchedule(treasurer, dayKey(1));
    expect(schedule.count).toBe(1);
    await db.update(schema.contributions).set({ status: "succeeded" }).where(eq(schema.contributions.id, c!.id));

    const claim = await svc.fileGiftAidClaim(treasurer, { filedOn: dayKey(1), scheduleCode: schedule.code });
    expect(claim).toMatchObject({ donationCount: 1, amountPennies: 2500 });
    expect((await svc.giftAidTotals(treasurer)).unclaimedCount).toBe(1);
  });

  it("lists what a claim over-claimed after a real part refund and a real full refund", async () => {
    const part = await gift(2000, 10, mary());
    const whole = await gift(1000, 5, ruth);
    for (const id of [part, whole]) await db.update(schema.contributions).set({ stripePaymentIntentId: `pi_${id}` }).where(eq(schema.contributions.id, id));
    expect((await svc.giftAidClaimsView(treasurer)).refundedAfterClaiming).toEqual({ count: 0, refundedPennies: 0, reclaimPennies: 0 });
    await file({ filedOn: dayKey(1), upTo: dayKey(1) });

    expect(await refunds.refundContribution(part, { amountPennies: 800 })).toMatchObject({ refunded: true });
    expect((await svc.giftAidClaimsView(treasurer)).refundedAfterClaiming).toEqual({ count: 1, refundedPennies: 800, reclaimPennies: 200 });
    expect(await refunds.refundContribution(whole)).toMatchObject({ refunded: true });
    expect((await svc.giftAidClaimsView(treasurer)).refundedAfterClaiming).toEqual({ count: 2, refundedPennies: 1800, reclaimPennies: 450 });
  });

  it("removing a claim frees its schedule to be recorded again and clears what it carried", async () => {
    await gift(2500, 10, mary());
    const claim = await file({ filedOn: dayKey(1), upTo: dayKey(1) });
    expect(claim.id).toBeTruthy();
    await svc.removeGiftAidClaim(treasurer, claim.id);
    const view = await svc.giftAidClaimsView(treasurer);
    expect(view.schedules).toHaveLength(1);
    const [d] = await db.select({ claimed: schema.giftAidDeclarations.claimedPennies }).from(schema.giftAidDeclarations);
    expect(d!.claimed).toBeNull();
    await svc.fileGiftAidClaim(treasurer, { filedOn: dayKey(1), scheduleCode: view.schedules[0]!.code });
  });

  it("leaves a schedule out of the waiting list once a gift on it is in a claim, and refuses it in the dry run and the real call alike", async () => {
    await gift(2500, 10, mary());
    const early = await svc.giftAidSchedule(treasurer, dayKey(3));
    await gift(1000, 5, ruth);
    const later = await svc.giftAidSchedule(treasurer, dayKey(1)); // carries both gifts
    expect((await svc.giftAidClaimsView(treasurer)).schedules.map((x) => x.code).sort()).toEqual([early.code, later.code].sort());

    await svc.fileGiftAidClaim(treasurer, { filedOn: dayKey(1), scheduleCode: later.code });
    // `early`'s one gift is now in a claim: it can no longer be recorded, so it is not offered.
    expect((await svc.giftAidClaimsView(treasurer)).schedules).toEqual([]);
    await expect(svc.giftAidScheduleToRecord(treasurer, early.code, null, dayKey(1))).rejects.toMatchObject({ message: expect.stringContaining("already") });
    await expect(svc.fileGiftAidClaim(treasurer, { filedOn: dayKey(1), scheduleCode: early.code })).rejects.toMatchObject({ code: "invalid" });
  });

  it("checks the dry run as the real call does: a future day, and a day before the last one covered", async () => {
    await gift(2500, 10, mary());
    const { code } = await svc.giftAidSchedule(treasurer, dayKey(1));
    await expect(svc.giftAidScheduleToRecord(treasurer, code, null, fmt.shiftDayKey(today(), 1))).rejects.toMatchObject({ code: "invalid" });
    await expect(svc.giftAidScheduleToRecord(treasurer, code, null, dayKey(2))).rejects.toMatchObject({ code: "invalid" });
    expect(await svc.giftAidScheduleToRecord(treasurer, code, null, dayKey(1))).toMatchObject({ donationCount: 1, amountPennies: 2500 });
  });

  it("records what the stored gifts add up to, so a deleted declaration leaves no stale figures", async () => {
    const id = await gift(2500, 10, mary());
    await gift(1000, 5, ruth);
    const sch = await svc.giftAidSchedule(treasurer, dayKey(1));
    expect(sch).toMatchObject({ count: 2, amountPennies: 3500 });
    await db.delete(schema.giftAidDeclarations).where(eq(schema.giftAidDeclarations.contributionId, id));

    expect(await svc.fileGiftAidClaim(treasurer, { filedOn: dayKey(1), scheduleCode: sch.code })).toMatchObject({ donationCount: 1, amountPennies: 1000 });
  });
});
