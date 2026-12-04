import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// 🛑 ONE LONDON DAY FOR A PERIOD END. The record (`renewalDate`) and the People
// list (`renews`) read `current_period_end` as the London day it falls on, as
// the account page, the reminders and the reports do. A period ending at London
// midnight in BST is 23:00 UTC the day before, and its UTC day put the record a
// day behind the member's own page.
//
// And the office's own date still reads back as typed: Save membership writes
// UTC midnight on the typed day, which is that same day in London in GMT and in
// BST, the two days the clocks change included.
describe.skipIf(!hasDb)("a period end, read as its London day (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let members: typeof import("../../src/services/members.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;

  const ACTOR_ID = "00000000-0000-4000-8000-00000000a001";
  const actor = { id: ACTOR_ID, role: "superadmin" } as unknown as Parameters<typeof import("../../src/services/members.js").updateMember>[0];
  let tierId = "";

  const aMember = async (email: string, currentPeriodEnd: Date) => {
    const [m] = await db.insert(schema.members).values({ email, firstName: "Ola", lastName: "Adeyemi" }).returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId,
      status: "active",
      renewalType: "manual",
      startedAt: new Date("2026-01-15T12:00:00Z"),
      currentPeriodEnd,
    });
    return m!.id;
  };
  const periodEndOf = async (memberId: string) =>
    (await db.select({ at: schema.memberships.currentPeriodEnd }).from(schema.memberships).where(eq(schema.memberships.memberId, memberId)))[0]!.at;
  const renewsOn = async (memberId: string) => (await members.listMembers(actor)).find((r) => r.id === memberId)?.renews;
  const changes = async (memberId: string) =>
    (await db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, memberId))).filter((r) => r.action === "member.membership_updated");

  beforeAll(async () => {
    db = await getTestDb();
    members = await import("../../src/services/members.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: ACTOR_ID, email: "office@example.org", firstName: "Office", lastName: "Staff" });
    const [t] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 9000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
  });

  // Explicit instants: vitest runs in the Mac's own zone, which is London.
  const midnights = [
    { clocks: "BST", periodEnd: new Date("2027-05-05T23:00:00Z"), renewalDate: "2027-05-06", renews: "06 May 2027" },
    { clocks: "GMT", periodEnd: new Date("2027-01-15T00:00:00Z"), renewalDate: "2027-01-15", renews: "15 Jan 2027" },
  ];
  for (const c of midnights) {
    it(`reads a period ending at London midnight in ${c.clocks} as that day, on the record and the People list`, async () => {
      const id = await aMember(`midnight-${c.clocks.toLowerCase()}@example.org`, c.periodEnd);
      expect((await members.getMemberForAdmin(actor, id))!.renewalDate).toBe(c.renewalDate);
      expect(await renewsOn(id)).toBe(c.renews);
    });

    it(`writes nothing when the record's own date is saved back, in ${c.clocks}`, async () => {
      const id = await aMember(`untouched-${c.clocks.toLowerCase()}@example.org`, c.periodEnd);
      const shown = (await members.getMemberForAdmin(actor, id))!.renewalDate!;
      await members.updateMember(actor, id, { renewalDate: shown });
      expect((await periodEndOf(id))?.toISOString(), "the instant Stripe or the import wrote is kept").toBe(c.periodEnd.toISOString());
      expect(await changes(id)).toEqual([]);
    });
  }

  it("reads a typed date back as typed, in BST, in GMT and on the days the clocks change", async () => {
    const id = await aMember("typed@example.org", new Date("2027-05-05T23:00:00Z"));
    const typed = [
      { day: "2027-07-31", renews: "31 Jul 2027" },
      { day: "2027-01-31", renews: "31 Jan 2027" },
      { day: "2027-03-28", renews: "28 Mar 2027" },
      { day: "2027-10-31", renews: "31 Oct 2027" },
      { day: "2027-09-30", renews: "30 Sept 2027" },
    ];
    for (const t of typed) {
      await members.updateMember(actor, id, { renewalDate: t.day });
      expect((await periodEndOf(id))?.toISOString(), t.day).toBe(`${t.day}T00:00:00.000Z`);
      expect((await members.getMemberForAdmin(actor, id))!.renewalDate, t.day).toBe(t.day);
      expect(await renewsOn(id), t.day).toBe(t.renews);
    }
    expect(await changes(id)).toHaveLength(typed.length);
  });
});
