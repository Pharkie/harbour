import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// "Are you still in training?", asked at renewal: no separate annual sweep, no
// auto-conversion, no chase list.
//
// The distinction these protect: this sets the tier for the COMING year and charges
// nothing. changeMembershipTier is the other thing — an office-led move partway
// through a year, pro-rated. Conflating them would either bill someone for answering
// a question, or quietly hand over a year at the discounted rate.
describe.skipIf(!hasDb)("student check (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let membership: typeof import("../../src/services/membership.js");

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    membership = await import("../../src/services/membership.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  // 🛑 A FIXED INSTANT, INSIDE THE ASKING WINDOW. The question is `applicable`
  // only when the renewal is close enough for the answer to be about something.
  // The fixture's period ends on 1 March 2027 and this is twenty days before it,
  // inside `MEMBERSHIP_MANUAL_OFFSETS` [30, 7], passed explicitly rather than
  // left to the wall clock.
  const NOW = new Date("2027-02-09T00:00:00Z");

  const tiers = async () =>
    db.insert(schema.membershipTiers).values([
      // 🛑 THE FLAG, NOT THE SLUG, is what makes this the tier that asks.
      { slug: "student", name: "Student member", pricePennies: 3500, billingInterval: "year", asksStillTraining: true },
      { slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" },
      { slug: "intl-member", name: "International member", pricePennies: 6000, billingInterval: "year" },
      { slug: "life", name: "Life member", pricePennies: 0 },
    ]);

  const memberOn = async (slug: string, status: "active" | "lapsed" = "active") => {
    await tiers();
    const [t] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, slug));
    const [m] = await db.insert(schema.members).values({ email: `${slug}@example.com`, firstName: "Stu", lastName: "Dent" }).returning();
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId: t!.id,
      status,
      currentPeriodEnd: new Date("2027-03-01T00:00:00Z"),
    });
    return { id: m!.id, role: "member" as const };
  };

  it("only applies to members on a tier that asks", async () => {
    const student = await memberOn("student");
    expect((await membership.getStudentCheck(student, NOW)).applicable).toBe(true);

    await resetDb();
    const full = await memberOn("uk-member");
    // A full member must see nothing at all rather than an irrelevant question.
    expect((await membership.getStudentCheck(full, NOW)).applicable).toBe(false);
  });

  it("recording 'still training' CHANGES NOTHING about the current membership", async () => {
    // The whole point of asking at renewal: answering must not cost anything today.
    const student = await memberOn("student");
    const before = (await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, student.id)))[0]!;

    const res = await membership.answerStudentCheck(student, { stillTraining: true, now: NOW });
    expect(res.stillTraining).toBe(true);
    expect(res.nextTierSlug).toBeNull();

    const after = (await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, student.id)))[0]!;
    expect(after.tierId).toBe(before.tierId); // still on student
    expect(after.currentPeriodEnd?.toISOString()).toBe(before.currentPeriodEnd?.toISOString());
  });

  it("records the destination when they've finished — and still doesn't move them yet", async () => {
    const student = await memberOn("student");
    const res = await membership.answerStudentCheck(student, { stillTraining: false, nextTierSlug: "uk-member", now: NOW });
    expect(res.stillTraining).toBe(false);
    expect(res.nextTierSlug).toBe("uk-member");

    const after = (await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, student.id)))[0]!;
    const [studentTier] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, "student"));
    expect(after.tierId).toBe(studentTier!.id); // NOT moved — that happens at renewal
  });

  it("refuses 'finished' without a destination", async () => {
    // An answer with nowhere to go is unactionable, and leaves the office guessing
    // which rate to renew them at.
    const student = await memberOn("student");
    await expect(membership.answerStudentCheck(student, { stillTraining: false, now: NOW })).rejects.toThrow(/which membership/i);
    await expect(membership.answerStudentCheck(student, { stillTraining: false, nextTierSlug: "nonsense", now: NOW })).rejects.toThrow(/which membership/i);
  });

  // /account/student-status says "Your membership runs to <date>. We'll ask
  // you this nearer the time." to a member who is `asked` but not
  // yet due. A training membership with no end date has no date to name and
  // no time to ask nearer to, so it is not asked at all.
  it("does not ask a training membership that has no end date", async () => {
    const student = await memberOn("student");
    await db.update(schema.memberships).set({ currentPeriodEnd: null }).where(eq(schema.memberships.memberId, student.id));
    const check = await membership.getStudentCheck(student, NOW);
    expect(check.applicable).toBe(false);
    expect(check.asked).toBe(false);
    expect(check.renewsOn).toBeNull();

    // With an end date out of the window it is asked, and the date is there.
    await db.update(schema.memberships).set({ currentPeriodEnd: new Date("2027-09-01T00:00:00Z") }).where(eq(schema.memberships.memberId, student.id));
    const later = await membership.getStudentCheck(student, NOW);
    expect(later.applicable).toBe(false);
    expect(later.asked).toBe(true);
    expect(later.renewsOn).toBe("2027-09-01");
  });

  it("refuses an answer from someone it doesn't apply to", async () => {
    const full = await memberOn("uk-member");
    await expect(membership.answerStudentCheck(full, { stillTraining: true, now: NOW })).rejects.toThrow(/doesn't apply/i);
  });

  // 🛑 A MEMBER WHO REJOINED HAS TWO ROWS. The question is decided by the latest
  // one and the answer is written to it alone, never to a dead cancelled row.
  it("reads the latest membership and writes only that row", async () => {
    await tiers();
    const [studentTier] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, "student"));
    const [ukTier] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, "uk-member"));
    const [m] = await db.insert(schema.members).values({ email: "rejoiner@example.com", firstName: "Re", lastName: "Joiner" }).returning();

    // The dead row FIRST, so an unordered `limit(1)` hands it back: Postgres
    // returns physical order, which is insert order on a freshly seeded table.
    // Cancelled rather than lapsed because `memberships_one_active_per_member`
    // allows only one active row, which is the shape a rejoiner actually has.
    const [old] = await db
      .insert(schema.memberships)
      .values({
        memberId: m!.id,
        tierId: ukTier!.id,
        status: "cancelled",
        currentPeriodEnd: new Date("2025-03-01T00:00:00Z"),
        createdAt: new Date("2024-03-01T00:00:00Z"),
      })
      .returning();
    const [live] = await db
      .insert(schema.memberships)
      .values({
        memberId: m!.id,
        tierId: studentTier!.id,
        status: "active",
        currentPeriodEnd: new Date("2027-03-01T00:00:00Z"),
        createdAt: new Date("2026-03-01T00:00:00Z"),
      })
      .returning();

    const actor = { id: m!.id, role: "member" as const };

    // The READ: the live student row decides it, not the cancelled UK one.
    const check = await membership.getStudentCheck(actor, NOW);
    expect(check.applicable).toBe(true);
    expect(check.currentTier).toBe("Student member");

    // The WRITE: one row, the live one.
    await membership.answerStudentCheck(actor, { stillTraining: false, nextTierSlug: "uk-member", now: NOW });

    const [liveAfter] = await db.select().from(schema.memberships).where(eq(schema.memberships.id, live!.id));
    const [oldAfter] = await db.select().from(schema.memberships).where(eq(schema.memberships.id, old!.id));
    expect(liveAfter!.studentStillTraining).toBe(false);
    expect(liveAfter!.studentNextTierId).toBe(ukTier!.id);
    expect(oldAfter!.studentCheckAnsweredAt).toBeNull();
    expect(oldAfter!.studentStillTraining).toBeNull();
    expect(oldAfter!.studentNextTierId).toBeNull();
  });
});
