import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

import type { UkcpRound } from "../../src/lib/registration-cycle.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The October round, member side (docs/ukcp-reaccreditation.md): a member's
// renewal runs on their own round's dates. The clock is put at 19 Aug 2026,
// between the two rounds' starts, where they disagree: the June round's
// 2025–26 year has ended and its 2026–27 year is running, while the October
// round's 2025–26 year (1 Oct 2025 – 30 Sept 2026) is still running.
describe.skipIf(!hasDb)("the October round, member side (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/accreditation.js");
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/accreditation.js");
    schema = await import("../../src/db/schema/index.js");
  });
  beforeEach(async () => {
    await resetDb();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-19T12:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());
  afterAll(async () => resetDb());

  let n = 0;
  const URLS = { successUrl: "https://example.org/paid", cancelUrl: "https://example.org/back" };
  async function registrant(round: UkcpRound) {
    n += 1;
    const [m] = await db
      .insert(schema.members)
      .values({ email: `registrant${n}@example.org`, firstName: "Rosa", lastName: `Round${n}`, ukcpRegistered: true, ukcpRound: round })
      .returning({ id: schema.members.id });
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: `round-tier-${n}`, name: "Full member", pricePennies: 12000, billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active" });
    return { id: m!.id, role: "member" as const };
  }

  const roundOf = async (id: string) =>
    (await db.select({ round: schema.accreditationSubmissions.round }).from(schema.accreditationSubmissions).where(eq(schema.accreditationSubmissions.id, id)))[0]?.round;

  it("starts the year just finished in the member's round, and records the round", async () => {
    const october = await registrant("october");
    const view = await svc.startOwnAccreditation(october);
    expect([view?.year, view?.round, view?.periodLabel]).toEqual([2025, "october", "1 Oct 2024 – 30 Sept 2025"]);
    expect(await roundOf(view!.id)).toBe("october");

    const june = await registrant("june");
    const juneView = await svc.startOwnAccreditation(june);
    expect([juneView?.year, juneView?.round, juneView?.periodLabel]).toEqual([2026, "june", "1 Jun 2025 – 31 May 2026"]);
  });

  it("offers each round its own two years", async () => {
    const october = await registrant("october");
    const june = await registrant("june");
    expect(await svc.startOwnAccreditation(october, 2027), "October's 2027 year has not begun").toBeNull();
    expect(await svc.startOwnAccreditation(june, 2027)).not.toBeNull();
    expect(await svc.startOwnAccreditation(june, 2025), "June's 2025 year is two behind").toBeNull();
    expect((await svc.startOwnAccreditation(october, 2026))?.periodLabel).toBe("1 Oct 2025 – 30 Sept 2026");
  });

  it("submits a year only once it has ended in the member's round", async () => {
    const october = await registrant("october");
    const running = await svc.startOwnAccreditation(october, 2026);
    expect(await svc.submitOwnAccreditation(october, running!.id, URLS)).toEqual({ ok: false, notFinished: true, endsOn: "30 September 2026" });

    // The same year in the June round ended on 31 May: refused for what is
    // missing, not for being early.
    const june = await registrant("june");
    const ended = await svc.startOwnAccreditation(june, 2026);
    expect(await svc.submitOwnAccreditation(june, ended!.id, URLS)).toMatchObject({ ok: false, missing: expect.any(Array) });
  });

  it("credits a Society event's CPD to the year it falls in on the member's round", async () => {
    const october = await registrant("october");
    const june = await registrant("june");
    // 10 Sept 2025 is in October's 2025 year and June's 2026 year; 10 Nov 2025
    // is in the 2026 year of both.
    const event = async (title: string, day: string) => {
      const [ev] = await db.insert(schema.events).values({ title, slug: title.toLowerCase().replace(/ /g, "-"), startsAt: new Date(`${day}T10:00:00Z`), cpdActivityType: 2, cpdHours: 3 }).returning();
      for (const m of [october, june]) await db.insert(schema.eventTickets).values({ eventId: ev!.id, memberId: m.id, attendeeEmail: `${m.id}@example.org` });
    };
    await event("September seminar", "2025-09-10");
    await event("November seminar", "2025-11-10");

    const credited = async (actor: { id: string; role: "member" }) =>
      ((await svc.startOwnAccreditation(actor, 2026))?.cpd ?? []).filter((e) => e.eventSourced).map((e) => e.description);
    expect(await credited(october)).toEqual(["November seminar"]);
    expect((await credited(june)).sort()).toEqual(["November seminar", "September seminar"]);
  });

  it("names the October dates to the supervisor confirming the hours", async () => {
    const october = await registrant("october");
    const view = await svc.startOwnAccreditation(october, 2025);
    await db.insert(schema.supervisionArrangements).values({ submissionId: view!.id, supervisorName: "Dr Sam Supervisor", supervisorEmail: "sam@example.org", totalHours: 12, frequency: "monthly", setting: "private", confirmationToken: "october-claim-token" });
    expect((await svc.getClaimByToken("october-claim-token"))?.periodLabel).toBe("1 Oct 2024 – 30 Sept 2025");
  });

  it("a corrected round moves the renewals the member can still edit, never one already filed", async () => {
    const member = await registrant("june");
    const draft = await svc.startOwnAccreditation(member, 2027);
    const filed = await svc.startOwnAccreditation(member, 2026);
    await db.update(schema.accreditationSubmissions).set({ status: "submitted" }).where(eq(schema.accreditationSubmissions.id, filed!.id));

    const [officer] = await db.insert(schema.members).values({ email: "registration@example.org", firstName: "Rita", lastName: "Officer" }).returning({ id: schema.members.id });
    const members = await import("../../src/services/members.js");
    await members.updateMember({ id: officer!.id, role: "registration_officer" } as never, member.id, { ukcpRound: "october" });

    expect(await roundOf(draft!.id)).toBe("october");
    expect(await roundOf(filed!.id), "a filed year keeps its round").toBe("june");
    expect((await svc.getOwnAccreditation(member, 2027))?.periodLabel).toBe("1 Oct 2026 – 30 Sept 2027");
  });
});
