import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Tier changes and repricing with the Stripe keys present, which is the only
// state they touch Stripe in. Every swap must send `proration_behavior: "none"`:
// nothing is billed today and the new rate applies from the next renewal. So
// every assertion reads the parameter.
class FakeStripeError extends Error {
  code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

type Update = { id: string; params: Record<string, unknown> };
const updates: Update[] = [];
/** Subscription ids whose `update` should be refused, and with what. */
const updateRefusedWith = new Map<string, Error>();

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: FakeStripeError };
    checkout = { sessions: { create: async () => ({ id: "cs_fake", url: "https://checkout.stripe.test/s" }) } };
    subscriptions = {
      retrieve: async (id: string) => ({ id, status: "active", items: { data: [{ id: `si_${id}`, price: { id: "price_old" } }] } }),
      update: async (id: string, params: Record<string, unknown>) => {
        const refusal = updateRefusedWith.get(id);
        if (refusal) throw refusal;
        updates.push({ id, params });
        return { id };
      },
      cancel: async (id: string) => ({ id, status: "canceled" }),
    };
  }
  return { default: FakeStripe };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("tier changes and repricing with Stripe live (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let membership: typeof import("../../src/services/membership.js");
  let tiers: typeof import("../../src/services/membership-tiers.js");

  const NOW = new Date("2026-09-05T12:00:00Z");
  const NEXT_YEAR = new Date("2027-03-01T00:00:00Z");
  const superadmin = { id: "00000000-0000-0000-0000-0000000000a1", role: "superadmin" as const };
  let seq = 0;

  beforeAll(async () => {
    // Captured at module scope, so before the first dynamic import; stubbed
    // rather than assigned so it cannot leak into the next file in this worker.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    membership = await import("../../src/services/membership.js");
    tiers = await import("../../src/services/membership-tiers.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    updates.length = 0;
    updateRefusedWith.clear();
    await db.insert(schema.members).values({ id: superadmin.id, email: "super@example.com", firstName: "Su", lastName: "Per" });
  });

  const seedTiers = async () => {
    const [student, uk] = await db
      .insert(schema.membershipTiers)
      .values([
        { slug: "student", name: "Student member", pricePennies: 3500, billingInterval: "year", stripePriceId: "price_student", sortOrder: 1 },
        { slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk", sortOrder: 2 },
      ])
      .returning();
    return { student: student!, uk: uk! };
  };

  const addMember = async (o: { tierId: string; subscriptionId: string }) => {
    seq += 1;
    const [m] = await db
      .insert(schema.members)
      .values({ email: `tier-${seq}@example.com`, firstName: "Tier", lastName: `Person${seq}` })
      .returning();
    const [ms] = await db
      .insert(schema.memberships)
      .values({ memberId: m!.id, tierId: o.tierId, status: "active", renewalType: "auto", currentPeriodEnd: NEXT_YEAR, stripeSubscriptionId: o.subscriptionId })
      .returning();
    return { member: m!, membership: ms! };
  };

  it("a tier change swaps the subscription onto the new Price, billing nothing today", async () => {
    const { student } = await seedTiers();
    const { member } = await addMember({ tierId: student.id, subscriptionId: "sub_one" });

    await membership.changeMembershipTier(superadmin, member.id, { toSlug: "uk-member", now: NOW });
    expect(updates).toEqual([{ id: "sub_one", params: { items: [{ id: "si_sub_one", price: "price_uk" }], proration_behavior: "none" } }]);
  });

  it("keeps the tier change when Stripe refuses, and says the billing side needs a human", async () => {
    const { student, uk } = await seedTiers();
    const { member, membership: ms } = await addMember({ tierId: student.id, subscriptionId: "sub_angry" });
    updateRefusedWith.set("sub_angry", new FakeStripeError("Your card was declined.", "card_declined"));

    const res = await membership.changeMembershipTier(superadmin, member.id, { toSlug: "uk-member", now: NOW });
    expect(res.summary).toContain("Stripe wouldn't take the change (Your card was declined.)");
    const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.id, ms.id));
    expect(row!.tierId).toBe(uk.id);
  });

  // Life, or any tier that bills nothing, has no Price to swap onto, and it never
  // lapses. So the move stops the old subscription renewing, and unhooks it from
  // the membership: Stripe then echoes `cancel_at_period_end` back as a
  // `cancel_membership` settlement, which must find nothing to cancel.
  const addLifeTier = async () => {
    const [life] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "life", name: "Life member", pricePennies: 0, billingInterval: null, sortOrder: 4 })
      .returning();
    return life!;
  };

  it("moving a card payer onto Life turns off auto-renewal, and they stay a member when Stripe echoes it", async () => {
    const { uk } = await seedTiers();
    const life = await addLifeTier();
    const { member, membership: ms } = await addMember({ tierId: uk.id, subscriptionId: "sub_life" });

    const res = await membership.changeMembershipTier(superadmin, member.id, { toSlug: "life", now: NOW });
    expect(updates).toEqual([{ id: "sub_life", params: { cancel_at_period_end: true } }]);
    expect(res.summary).toBe("UK member → Life member. Auto-renewal is off, so their card won't be charged again.");

    const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.id, ms.id));
    expect(row).toMatchObject({ tierId: life.id, status: "active", stripeSubscriptionId: null, renewalType: "manual", cancelAt: null, currentPeriodEnd: NEXT_YEAR });

    const stripe = await import("../../src/services/stripe.js");
    await stripe.applySettlement({ kind: "cancel_membership", subscriptionId: "sub_life", cancelAt: NEXT_YEAR });
    const [after] = await db.select().from(schema.memberships).where(eq(schema.memberships.id, ms.id));
    expect(after).toMatchObject({ status: "active", cancelAt: null });

    const [audit] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.tier_changed"));
    expect(audit!.detail).toEqual({ from: "UK member", to: "Life member", autoRenewal: "turned off", subscription: "sub_life" });
  });

  it("says so when Stripe won't turn auto-renewal off, naming the subscription", async () => {
    const { uk } = await seedTiers();
    await addLifeTier();
    const { member } = await addMember({ tierId: uk.id, subscriptionId: "sub_stuck" });
    updateRefusedWith.set("sub_stuck", new FakeStripeError("No such subscription: 'sub_stuck'", "resource_missing"));

    const res = await membership.changeMembershipTier(superadmin, member.id, { toSlug: "life", now: NOW });
    expect(res.summary).toContain("Stripe wouldn't turn off auto-renewal, so the billing side needs a human.");
    const [audit] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.tier_changed"));
    expect(audit!.detail).toEqual({ from: "UK member", to: "Life member", autoRenewal: "still on, turn it off in Stripe", subscription: "sub_stuck" });
  });

  it("moving somebody with no subscription onto Life tells Stripe nothing", async () => {
    const { uk } = await seedTiers();
    const life = await addLifeTier();
    const [m] = await db.insert(schema.members).values({ email: "manual-life@example.com", firstName: "Manual", lastName: "Payer" }).returning();
    const [ms] = await db
      .insert(schema.memberships)
      .values({ memberId: m!.id, tierId: uk.id, status: "active", renewalType: "manual", currentPeriodEnd: NEXT_YEAR })
      .returning();

    await membership.changeMembershipTier(superadmin, m!.id, { toSlug: "life", now: NOW });
    expect(updates).toEqual([]);
    const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.id, ms!.id));
    expect(row).toMatchObject({ tierId: life.id, status: "active", renewalType: "manual", stripeSubscriptionId: null });
    const [audit] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.tier_changed"));
    expect(audit!.detail).toEqual({ from: "UK member", to: "Life member" });
  });

  it("stripe:reprice lists a subscription on an old Price, and --apply moves it with no proration", async () => {
    const { uk } = await seedTiers();
    await addMember({ tierId: uk.id, subscriptionId: "sub_old" });

    const dry = await tiers.repriceSubscriptions({ apply: false, now: NOW });
    expect(dry.rows).toMatchObject([{ subscriptionId: "sub_old", fromPriceId: "price_old", toPriceId: "price_uk", outcome: "pending" }]);
    expect(updates).toHaveLength(0);

    const applied = await tiers.repriceSubscriptions({ apply: true, now: NOW });
    expect(applied.rows[0]!.outcome).toBe("moved");
    expect(updates).toEqual([{ id: "sub_old", params: { items: [{ id: "si_sub_old", price: "price_uk" }], proration_behavior: "none" } }]);
  });
});
