import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { desc, eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Provenance for tier changes: the tier IDS, and one row per move. Not the
// summary text, which is copy.
describe.skipIf(!hasDb)("membership tier change provenance (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let membership: typeof import("../../src/services/membership.js");
  let history: typeof import("../../src/services/membership-tier-history.js");

  const NOW = new Date("2026-09-03T12:00:00Z");

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    membership = await import("../../src/services/membership.js");
    history = await import("../../src/services/membership-tier-history.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  /** A real staff row, because `actor_id` is a foreign key and the label is read
   *  off the member record — a made-up uuid would test neither. */
  const anAdmin = async () => {
    const [a] = await db
      .insert(schema.members)
      .values({ email: "registrar@example.com", firstName: "Ruth", lastName: "Registrar" })
      .returning();
    return { id: a!.id, role: "superadmin" as const };
  };

  /** A member on `slug`, with a renewal date `days` away. Arranges its own tiers. */
  const aMember = async (slug: string, days: number) => {
    await db.insert(schema.membershipTiers).values([
      { slug: "student", name: "Student member", pricePennies: 3500, billingInterval: "year" },
      { slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" },
      { slug: "intl-member", name: "International member", pricePennies: 6000, billingInterval: "year" },
    ]);
    const [tier] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, slug));
    const [m] = await db.insert(schema.members).values({ email: `prov-${slug}@example.com`, firstName: "Prov", lastName: "Test" }).returning();
    const [ms] = await db
      .insert(schema.memberships)
      .values({
        memberId: m!.id,
        tierId: tier!.id,
        status: "active",
        renewalType: "manual",
        currentPeriodEnd: new Date(NOW.getTime() + days * 86_400_000),
      })
      .returning();
    return { member: m!, membership: ms!, tier: tier! };
  };

  const tierIdOf = async (slug: string) => {
    const [t] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, slug));
    return t!.id;
  };

  const provenanceFor = async (memberId: string) =>
    db
      .select()
      .from(schema.membershipTierChanges)
      .where(eq(schema.membershipTierChanges.memberId, memberId))
      .orderBy(desc(schema.membershipTierChanges.changedAt));

  it("a change writes exactly one row, with the tier IDs and the actor", async () => {
    const admin = await anAdmin();
    const { member, membership: ms } = await aMember("student", 91);
    const from = await tierIdOf("student");
    const to = await tierIdOf("uk-member");

    await membership.changeMembershipTier(admin, member.id, { toSlug: "uk-member", now: NOW });

    const rows = await provenanceFor(member.id);
    expect(rows).toHaveLength(1);
    // Ids, not names: names are editable and not unique.
    expect(rows[0]!.fromTierId).toBe(from);
    expect(rows[0]!.toTierId).toBe(to);
    expect(rows[0]!.membershipId).toBe(ms.id);
    expect(rows[0]!.reason).toBe("change");
    expect(rows[0]!.changedAt.toISOString()).toBe(NOW.toISOString());
    expect(rows[0]!.actorId).toBe(admin.id);
    expect(rows[0]!.actorLabel).toBe("Ruth Registrar");
  });

  it("attributes an actor whose account is gone WITHOUT losing the row", async () => {
    // `actor_id` is a foreign key, so an id that no longer resolves would make
    // the insert fail. The row survives, and the label carries the attribution.
    const { member } = await aMember("student", 91);
    const ghost = { id: "00000000-0000-0000-0000-0000000000c1", role: "superadmin" as const };
    await membership.changeMembershipTier(ghost, member.id, { toSlug: "uk-member", now: NOW });

    const [row] = await provenanceFor(member.id);
    expect(row!.actorId).toBeNull();
    expect(row!.actorLabel).toMatch(/deleted account/i);
  });

  it("refuses a row that says a member moved to the tier they were already on", async () => {
    const admin = await anAdmin();
    const { member, membership: ms, tier } = await aMember("student", 91);
    await expect(
      db.transaction(async (tx) =>
        history.recordTierChange(tx, admin, {
          memberId: member.id,
          membershipId: ms.id,
          fromTierId: tier.id,
          toTierId: tier.id,
          reason: "correction",
        }),
      ),
    ).rejects.toThrow(/not a move/i);
  });

  it("will not let a tier be deleted out from under its own provenance", async () => {
    // `membership_periods.tier_id` is ON DELETE SET NULL; here the delete must
    // FAIL, because a row saying somebody moved from nowhere still looks like
    // provenance.
    const admin = await anAdmin();
    const { member } = await aMember("student", 91);
    await membership.changeMembershipTier(admin, member.id, { toSlug: "uk-member", now: NOW });

    const studentTier = await tierIdOf("student");
    await expect(db.delete(schema.membershipTiers).where(eq(schema.membershipTiers.id, studentTier))).rejects.toThrow();

    const [row] = await provenanceFor(member.id);
    expect(row!.fromTierId).toBe(studentTier);
  });
});
