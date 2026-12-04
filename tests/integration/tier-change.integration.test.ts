import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Changing a member's tier from their record: the tier moves now, the renewal
// date stays, and the new rate applies from their next renewal. Nothing is
// charged or credited today. The Stripe half is stripe-tier-live.integration.
describe.skipIf(!hasDb)("membership tier changes (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let membership: typeof import("../../src/services/membership.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000c1", role: "superadmin" as const };
  const NOW = new Date("2026-07-27T12:00:00Z");

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    membership = await import("../../src/services/membership.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  /** A member on `slug`, with a renewal date `days` away. */
  const aMember = async (slug: string, days: number) => {
    await db.insert(schema.membershipTiers).values([
      { slug: "student", name: "Student member", pricePennies: 3500, billingInterval: "year" },
      { slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" },
      { slug: "intl-member", name: "International member", pricePennies: 6000, billingInterval: "year" },
    ]);
    const [tier] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, slug));
    const [m] = await db.insert(schema.members).values({ email: `tier-${slug}@example.com`, firstName: "Tier", lastName: "Test" }).returning();
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId: tier!.id,
      status: "active",
      renewalType: "manual",
      currentPeriodEnd: new Date(NOW.getTime() + days * 86_400_000),
    });
    return m!;
  };

  const tierOf = async (memberId: string) => {
    const [row] = await db
      .select({ slug: schema.membershipTiers.slug, periodEnd: schema.memberships.currentPeriodEnd })
      .from(schema.memberships)
      .innerJoin(schema.membershipTiers, eq(schema.membershipTiers.id, schema.memberships.tierId))
      .where(eq(schema.memberships.memberId, memberId));
    return row!;
  };

  it("moves the tier now, keeps the renewal date, and charges nothing today", async () => {
    const m = await aMember("student", 91);
    const before = (await tierOf(m.id)).periodEnd;

    const res = await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    expect(res.summary).toBe("Student member → UK member. The new rate applies from their next renewal.");
    const after = await tierOf(m.id);
    expect(after.slug).toBe("uk-member");
    expect(after.periodEnd?.toISOString()).toBe(before?.toISOString());
  });

  // 🛑 THE RECORD'S OWN SAVE CANNOT MOVE A TIER. It would write `tier_id` with
  // no `membership_tier_changes` row and no Price swap, and onto Life it would
  // leave the subscription charging. Refused whole, so the caller is told.
  it("refuses a tier sent to the record's PATCH, and writes nothing", async () => {
    const m = await aMember("student", 91);
    const before = await tierOf(m.id);
    const route = await import("../../src/pages/api/members/[id].ts");
    const res = await route.PATCH({
      params: { id: m.id },
      request: new Request(`http://localhost/api/members/${m.id}`, { method: "PATCH", body: JSON.stringify({ tierSlug: "uk-member", renewalDate: "2030-04-01" }) }),
      locals: { actor: admin },
    } as unknown as Parameters<typeof route.PATCH>[0]);

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error?: string }).error).toMatch(/Change tier/);
    const after = await tierOf(m.id);
    expect(after.slug, "the PATCH moved the tier").toBe("student");
    expect(after.periodEnd?.toISOString(), "the rest of a refused save was written").toBe(before.periodEnd?.toISOString());
    expect(await db.select().from(schema.membershipTierChanges).where(eq(schema.membershipTierChanges.memberId, m.id))).toHaveLength(0);
  });

  it("refuses a no-op and an unknown tier", async () => {
    const m = await aMember("student", 91);
    await expect(membership.changeMembershipTier(admin, m.id, { toSlug: "student", now: NOW })).rejects.toThrow(/already on that tier/i);
    await expect(membership.changeMembershipTier(admin, m.id, { toSlug: "nope", now: NOW })).rejects.toThrow(/unknown tier/i);
  });

  // Life has no end date, and the reminders and the lapse run work from one:
  // moved onto a paid tier without one, the member is never asked and never lapses.
  it("asks for a renewal date ahead before moving a Life member onto a paid tier", async () => {
    const m = await aMember("student", 91);
    await db.insert(schema.membershipTiers).values({ slug: "life", name: "Life member", pricePennies: 0, billingInterval: null });
    const [life] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, "life"));
    await db.update(schema.memberships).set({ tierId: life!.id, currentPeriodEnd: null }).where(eq(schema.memberships.memberId, m.id));

    await expect(membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW })).rejects.toThrow("Set a renewal date first");
    await db.update(schema.memberships).set({ currentPeriodEnd: new Date(NOW.getTime() - 86_400_000) }).where(eq(schema.memberships.memberId, m.id));
    await expect(membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW })).rejects.toThrow("Set a renewal date first");
    expect((await tierOf(m.id)).slug).toBe("life");

    await db.update(schema.memberships).set({ currentPeriodEnd: new Date(NOW.getTime() + 30 * 86_400_000) }).where(eq(schema.memberships.memberId, m.id));
    const res = await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member", now: NOW });
    expect(res.toTier).toBe("UK member");
  });
});
