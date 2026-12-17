import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The rules that protect money and a donor's tax position. Each of these is a
// thing the product could plausibly get wrong, and each would be discovered by
// HMRC or an accountant rather than by a user.
describe.skipIf(!hasDb)("Gift Aid (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/gift-aid.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const staff = { id: "00000000-0000-0000-0000-0000000000a1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/gift-aid.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: staff.id, email: "t@example.com", firstName: "T", lastName: "R" });
  });

  /** Settings exist but Gift Aid is unconfigured unless we say otherwise. */
  const configure = async (reference: string | null) => {
    const [row] = await db.select({ id: schema.appSettings.id }).from(schema.appSettings).limit(1);
    if (row) {
      await db.update(schema.appSettings).set({ giftAidHmrcReference: reference }).where(eq(schema.appSettings.id, row.id));
    } else {
      await db.insert(schema.appSettings).values({
        societyName: "Example Society", charityNo: "1234567", address: "London", contactEmail: "a@example.com",
        journalDefaultAccess: "members", emailFromName: "Example Society", emailFromEmail: "a@example.com",
        giftAidHmrcReference: reference,
      });
    }
  };

  /** Given a week ago unless said otherwise: a claim covers donations up to
   *  yesterday. */
  const contribution = async (type: "donation" | "event_ticket", amountPennies = 500, status: "succeeded" | "pending" = "succeeded") => {
    const createdAt = new Date(Date.now() - 7 * 86_400_000);
    const [c] = await db.insert(schema.contributions).values({ memberId: staff.id, type, amountPennies, status, createdAt }).returning({ id: schema.contributions.id });
    return c!.id;
  };

  const declare = (contributionId: string) =>
    svc.recordDeclaration({ contributionId, memberId: staff.id, name: "Ada Lovelace", address: "14 Hollin Row, London" });

  it("collects NOTHING until an HMRC reference is set", async () => {
    await configure(null);
    expect(await svc.giftAidEnabled()).toBe(false);
    // We do not ask people to make a statement about their own tax position when
    // we have no means to file it.
    expect(await declare(await contribution("donation"))).toEqual({ ok: false, reason: "not_configured" });
  });

  it("REFUSES a declaration on an event ticket — Gift Aid can't be claimed on one", async () => {
    await configure("AB12345");
    // The attendee receives a place in return, so it is a purchase, not a gift.
    expect(await declare(await contribution("event_ticket", 3000))).toEqual({ ok: false, reason: "not_a_donation" });
  });

  it("accepts one on the donation booked alongside that ticket", async () => {
    await configure("AB12345");
    await contribution("event_ticket", 3000); // the booking
    const donation = await contribution("donation", 500); // its own line
    const r = await declare(donation);
    expect(r.ok).toBe(true);
  });

  it("won't take a second declaration on the same donation — that's a double claim", async () => {
    await configure("AB12345");
    const donation = await contribution("donation");
    expect((await declare(donation)).ok).toBe(true);
    expect(await declare(donation)).toEqual({ ok: false, reason: "already_declared" });
  });

  it("refuses a declaration with no name or address — HMRC can't file it", async () => {
    await configure("AB12345");
    const donation = await contribution("donation");
    expect(await svc.recordDeclaration({ contributionId: donation, name: "  ", address: "14 Hollin Row" })).toEqual({ ok: false, reason: "incomplete" });
    expect(await svc.recordDeclaration({ contributionId: donation, name: "Ada", address: "" })).toEqual({ ok: false, reason: "incomplete" });
  });

  it("records DECLARED without claiming anything", async () => {
    await configure("AB12345");
    await declare(await contribution("donation", 500));

    const t = await svc.giftAidTotals(staff);
    expect(t).toMatchObject({ declaredCount: 1, declaredPennies: 500, reclaimablePennies: 125, claimedCount: 0, claimedPennies: 0 });
    // The distinction the model exists for: we have a declaration, we have filed
    // nothing. Reporting these as one number overstates income.
    expect(t.claimedReclaimPennies).toBe(0);
    expect(t.reference).toBe("AB12345");
  });

  it("separates claimed from declared once a claim is filed", async () => {
    await configure("AB12345");
    await declare(await contribution("donation", 2000));
    await svc.fileGiftAidClaim(staff, { filedOn: svc.latestClaimableDay(), upTo: svc.latestClaimableDay(), hmrcReference: "CLAIM-1", scheduleCode: (await svc.giftAidSchedule(staff, svc.latestClaimableDay())).code });

    const t = await svc.giftAidTotals(staff);
    expect(t).toMatchObject({ declaredCount: 1, claimedCount: 1, claimedPennies: 2000, claimedReclaimPennies: 500, unclaimedCount: 0, unclaimedPennies: 0 });
    expect((await svc.giftAidClaimsView(staff)).next.donationCount).toBe(0);
  });

  it("counts only SETTLED donations — a pending payment has no gift to reclaim on", async () => {
    await configure("AB12345");
    await declare(await contribution("donation", 500, "pending"));
    const t = await svc.giftAidTotals(staff);
    expect(t.declaredCount).toBe(0);
    expect(t.declaredPennies).toBe(0);
  });

  it("shows what the treasurer would file next", async () => {
    await configure("AB12345");
    await declare(await contribution("donation", 800));
    expect((await svc.giftAidClaimsView(staff)).next).toMatchObject({ donationCount: 1, amountPennies: 800, reclaimPennies: 200 });
  });

  // A partial refund leaves the gift `succeeded` with the refunded part on the
  // row; HMRC is owed 25% of what the Society kept, not of what was first paid.
  it("claims on a gift net of a partial refund", async () => {
    await configure("AB12345");
    const donation = await contribution("donation", 1000);
    await declare(donation);
    await db.update(schema.contributions).set({ refundAmountPennies: 364 }).where(eq(schema.contributions.id, donation));

    expect(await svc.giftAidTotals(staff)).toMatchObject({ declaredCount: 1, declaredPennies: 636, reclaimablePennies: 159 });
    expect((await svc.giftAidClaimsView(staff)).next).toMatchObject({ amountPennies: 636, reclaimPennies: 159 });
  });

  it("counts each donor once: a member by their record, a guest by name and postcode", async () => {
    await configure("AB12345");
    await declare(await contribution("donation", 500));
    await declare(await contribution("donation", 700));
    const guest = async (name: string, postcode: string) => {
      const [c] = await db.insert(schema.contributions).values({ type: "donation", amountPennies: 300, status: "succeeded" }).returning({ id: schema.contributions.id });
      return svc.recordDeclaration({ contributionId: c!.id, name, address: "1 High St, Leeds", postcode });
    };
    await guest("Grace Hopper", "LS1 1AK");
    await guest(" grace hopper", "ls11ak");
    await guest("Grace Hopper", "YO1 7HK");
    expect(await svc.giftAidTotals(staff)).toMatchObject({ declaredCount: 5, donorCount: 3 });
  });

  it("shows the declarations and totals to a role that holds money", async () => {
    await configure("AB12345");
    await declare(await contribution("donation", 800));
    expect((await svc.giftAidClaimsView(staff)).next.donationCount).toBe(1);
    expect((await svc.giftAidTotals(staff)).declaredCount).toBe(1);
  });
});
