import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// A staff move off a student tier, with Stripe live (faked): the Price calls
// that carry the money, and the renewal paths a card-less member takes, which
// must bill the waiting tier rather than the student one.
//
// The fakes record their arguments, because the arguments are the behaviour:
// which Price a subscription is moved onto, created with, or a Checkout bills.

/** The Price each subscription is on, as Stripe holds it. */
const subPrice = new Map<string, string>();
const updates: { id: string; price: unknown }[] = [];
const subsCreated: Record<string, unknown>[] = [];
const sessionsCreated: Record<string, unknown>[] = [];

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: Error };
    customers = { update: async (id: string) => ({ id }) };
    setupIntents = { retrieve: async (id: string) => ({ id, payment_method: { id: "pm_saved", card: { brand: "visa", last4: "4242", exp_month: 10, exp_year: 2030 } } }) };
    checkout = {
      sessions: {
        create: async (params: Record<string, unknown>) => {
          sessionsCreated.push(params);
          return { id: `cs_${sessionsCreated.length}`, url: "https://checkout.stripe.test/s" };
        },
        list: async () => ({ data: [] }),
        retrieve: async (id: string) => ({ id, status: "expired" }),
        expire: async (id: string) => ({ id }),
      },
    };
    subscriptions = {
      retrieve: async (id: string) => ({ id, status: "active", items: { data: [{ id: "si_1", price: { id: subPrice.get(id) ?? "price_student" } }] }, default_payment_method: null }),
      update: async (id: string, params: { items?: { price?: string }[] }) => {
        const price = params.items?.[0]?.price;
        updates.push({ id, price });
        if (typeof price === "string") subPrice.set(id, price);
        return { id };
      },
      create: async (params: Record<string, unknown>) => {
        subsCreated.push(params);
        return { id: `sub_made_${subsCreated.length}` };
      },
    };
  }
  return { default: FakeStripe };
});

/** Members whose tier-history write fails: a bad row for the nightly run. */
const historyFailsFor = new Set<string>();
vi.mock("../../src/services/membership-tier-history.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/membership-tier-history.js")>();
  return {
    ...actual,
    recordTierChange: async (...args: Parameters<typeof actual.recordTierChange>) => {
      if (historyFailsFor.has(args[2].memberId)) throw new Error("history write refused");
      return actual.recordTierChange(...args);
    },
  };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("a waiting move off a student tier, with Stripe live (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let membership: typeof import("../../src/services/membership.js");
  let pending: typeof import("../../src/services/pending-tier-move.js");
  let stripe: typeof import("../../src/services/stripe.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000c1", role: "superadmin" as const };
  const DAY = 86_400_000;
  let ukId = "";

  beforeAll(async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    membership = await import("../../src/services/membership.js");
    pending = await import("../../src/services/pending-tier-move.js");
    stripe = await import("../../src/services/stripe.js");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });
  beforeEach(async () => {
    await resetDb();
    subPrice.clear();
    updates.length = 0;
    subsCreated.length = 0;
    sessionsCreated.length = 0;
    historyFailsFor.clear();
    await db.insert(schema.membershipTiers).values([
      { slug: "student", name: "Student member", pricePennies: 3500, billingInterval: "year", asksStillTraining: true, stripePriceId: "price_student" },
      { slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk" },
    ]);
    ukId = (await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, "uk-member")))[0]!.id;
  });

  const aStudent = async (o: { subscriptionId?: string; periodEnd: Date; customer?: string; email?: string }) => {
    const [tier] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, "student"));
    const [m] = await db.insert(schema.members).values({ email: o.email ?? "s@example.com", firstName: "Stu", lastName: "Dent", stripeCustomerId: o.customer ?? null }).returning();
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId: tier!.id,
      status: "active",
      renewalType: o.subscriptionId ? "auto" : "manual",
      stripeSubscriptionId: o.subscriptionId ?? null,
      currentPeriodEnd: o.periodEnd,
      startedAt: new Date(Date.now() - 300 * DAY),
    });
    return m!;
  };
  const tierOf = async (memberId: string) =>
    (
      await db
        .select({ slug: schema.membershipTiers.slug, pendingId: schema.memberships.pendingTierId })
        .from(schema.memberships)
        .innerJoin(schema.membershipTiers, eq(schema.membershipTiers.id, schema.memberships.tierId))
        .where(eq(schema.memberships.memberId, memberId))
    )[0]!;

  it("moves the subscription onto the new Price when the move is scheduled, and back onto the Price it was on when cancelled", async () => {
    const m = await aStudent({ subscriptionId: "sub_stu", periodEnd: new Date(Date.now() + 60 * DAY) });
    // Grandfathered on an older student Price than the tier's current one.
    subPrice.set("sub_stu", "price_student_2025");
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member" });
    expect(updates).toEqual([{ id: "sub_stu", price: "price_uk" }]);
    expect((await tierOf(m.id)).slug).toBe("student");

    await pending.cancelPendingTierMove(admin, m.id);
    expect(updates.at(-1)).toEqual({ id: "sub_stu", price: "price_student_2025" });
    expect((await tierOf(m.id)).pendingId).toBeNull();
  });

  it("the cancel's guarded clear loses to a renewal that applied the move first, and swaps no Price back", async () => {
    const m = await aStudent({ subscriptionId: "sub_stu", periodEnd: new Date(Date.now() + 60 * DAY) });
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member" });
    // What the cancel read before the renewal landed.
    const [read] = await db.select({ id: schema.memberships.id, pendingId: schema.memberships.pendingTierId }).from(schema.memberships).where(eq(schema.memberships.memberId, m.id));
    await stripe.applySettlement({ kind: "renew_membership", subscriptionId: "sub_stu", currentPeriodEnd: new Date(Date.now() + 425 * DAY), invoiceId: "in_1", billingReason: "subscription_cycle", amountPaidPennies: 5000 });
    expect((await tierOf(m.id)).slug).toBe("uk-member");
    expect(await pending.takeBackMove(read!.id, read!.pendingId!)).toBe(false);
    expect(updates.some((u) => u.price === "price_student")).toBe(false);
  });

  it("the guarded clear takes back a move still waiting", async () => {
    const m = await aStudent({ periodEnd: new Date(Date.now() + 60 * DAY) });
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member" });
    const [read] = await db.select({ id: schema.memberships.id, pendingId: schema.memberships.pendingTierId }).from(schema.memberships).where(eq(schema.memberships.memberId, m.id));
    expect(await pending.takeBackMove(read!.id, read!.pendingId!)).toBe(true);
    expect((await tierOf(m.id)).pendingId).toBeNull();
  });

  it("one row that fails does not stop the nightly run moving the others", async () => {
    const a = await aStudent({ periodEnd: new Date(Date.now() + 60 * DAY), email: "a@example.com" });
    const b = await aStudent({ periodEnd: new Date(Date.now() + 60 * DAY), email: "b@example.com" });
    for (const m of [a, b]) await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member" });
    await db.update(schema.memberships).set({ currentPeriodEnd: new Date(Date.now() + 425 * DAY) });
    historyFailsFor.add(a.id);
    expect(await pending.applyDueTierMoves()).toBe(1);
    expect((await tierOf(a.id)).slug).toBe("student");
    expect((await tierOf(b.id)).slug).toBe("uk-member");
  });

  it("stripe:reprice leaves a subscription on the waiting tier's Price", async () => {
    const m = await aStudent({ subscriptionId: "sub_stu", periodEnd: new Date(Date.now() + 60 * DAY) });
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member" });
    expect(subPrice.get("sub_stu")).toBe("price_uk");
    const { repriceSubscriptions } = await import("../../src/services/membership-tiers.js");
    expect((await repriceSubscriptions({ apply: false })).rows).toEqual([]);
    // Without the move, the same subscription is a mismatch.
    await pending.cancelPendingTierMove(admin, m.id);
    subPrice.set("sub_stu", "price_uk");
    expect((await repriceSubscriptions({ apply: false })).rows).toHaveLength(1);
  });

  it("an activation for the waiting tier while the year still runs leaves the move for the renewal", async () => {
    const m = await aStudent({ periodEnd: new Date(Date.now() + 60 * DAY) });
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member" });
    await stripe.applySettlement({ kind: "activate_membership", subscriptionId: "sub_early", customerId: "cus_early", memberId: m.id, tierId: ukId, rejoinMemberId: null, rejoinMarketingOptIn: false, occurredAt: new Date() });
    const r = await tierOf(m.id);
    expect(r.slug).toBe("student");
    expect(r.pendingId).toBe(ukId);
  });

  it("replaying an activation preserves the tier staff subsequently changed and their next waiting move", async () => {
    const m = await aStudent({ periodEnd: new Date(Date.now() + 60 * DAY) });
    const paid = { kind: "activate_membership", subscriptionId: "sub_paid", customerId: "cus_paid", memberId: m.id, tierId: ukId, rejoinMemberId: null, rejoinMarketingOptIn: false, occurredAt: new Date() } as const;
    await stripe.applySettlement(paid);
    expect((await tierOf(m.id)).slug).toBe("uk-member");

    await membership.changeMembershipTier(admin, m.id, { toSlug: "student" });
    await stripe.applySettlement(paid);
    expect(await tierOf(m.id)).toEqual({ slug: "student", pendingId: null });

    const [other] = await db.insert(schema.membershipTiers).values({ slug: "overseas", name: "Overseas member", pricePennies: 4500, billingInterval: "year", stripePriceId: "price_overseas" }).returning();
    await membership.changeMembershipTier(admin, m.id, { toSlug: "overseas" });
    const [before] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m.id));
    expect(before!.pendingTierId).toBe(other!.id);

    await stripe.applySettlement(paid);
    const [after] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m.id));
    expect(await tierOf(m.id)).toEqual({ slug: "student", pendingId: other!.id });
    expect(after!.pendingTierAfter).toEqual(before!.pendingTierAfter);
    expect(after!.pendingTierPriorPriceId).toEqual(before!.pendingTierPriorPriceId);
    expect(subPrice.get("sub_paid")).toBe("price_overseas");
  });

  it.each([true, false])("a replay does not pay for a later move back to its bought tier (Session date present: %s)", async (dated) => {
    const m = await aStudent({ periodEnd: new Date(Date.now() + 60 * DAY) });
    const paid = { kind: "activate_membership", subscriptionId: "sub_paid", customerId: "cus_paid", memberId: m.id, tierId: ukId, rejoinMemberId: null, rejoinMarketingOptIn: false, ...(dated ? { occurredAt: new Date(Date.now() - 1000) } : {}) } as const;
    await stripe.applySettlement(paid);
    await membership.changeMembershipTier(admin, m.id, { toSlug: "student" });
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member" });
    expect(await tierOf(m.id)).toEqual({ slug: "student", pendingId: ukId });

    // The next renewal is overdue, but this is still last year's Checkout.
    await db.update(schema.memberships).set({ currentPeriodEnd: new Date(Date.now() - DAY) }).where(eq(schema.memberships.memberId, m.id));
    await stripe.applySettlement(paid);
    expect(await tierOf(m.id)).toEqual({ slug: "student", pendingId: ukId });
    const history = await db.select().from(schema.membershipTierChanges).where(eq(schema.membershipTierChanges.memberId, m.id));
    expect(history).toHaveLength(1);
  });

  it("a failed move history write rolls back activation and the retry settles both once", async () => {
    const m = await aStudent({ periodEnd: new Date(Date.now() + 10 * DAY) });
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member" });
    await pending.applyPendingTierMoveNow(admin, m.id);
    await membership.changeMembershipTier(admin, m.id, { toSlug: "student" });
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member" });
    await db.update(schema.memberships).set({ currentPeriodEnd: new Date(Date.now() - 4 * DAY) }).where(eq(schema.memberships.memberId, m.id));
    const paid = { kind: "activate_membership", subscriptionId: "sub_retry_move", customerId: "cus_retry", memberId: m.id, tierId: ukId, rejoinMemberId: null, rejoinMarketingOptIn: false } as const;
    historyFailsFor.add(m.id);
    await expect(stripe.applySettlement(paid)).rejects.toThrow("history write refused");
    const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m.id));
    expect(row!.stripeSubscriptionId).toBeNull();
    expect(await tierOf(m.id)).toEqual({ slug: "student", pendingId: ukId });

    historyFailsFor.delete(m.id);
    await stripe.applySettlement(paid);
    await stripe.applySettlement(paid);
    const [after] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m.id));
    expect(after!.stripeSubscriptionId).toBe("sub_retry_move");
    expect(await tierOf(m.id)).toEqual({ slug: "uk-member", pendingId: null });
    const history = await db.select().from(schema.membershipTierChanges).where(and(eq(schema.membershipTierChanges.memberId, m.id), eq(schema.membershipTierChanges.toTierId, ukId)));
    expect(history).toHaveLength(2); // One older move and one paid move.
  });

  it("card capture with a move waiting subscribes them on the new tier's Price", async () => {
    const m = await aStudent({ periodEnd: new Date(Date.now() + 60 * DAY), customer: "cus_stu" });
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member" });
    await stripe.applySettlement({ kind: "start_autorenewal", setupIntentId: "seti_1", customerId: "cus_stu", memberId: m.id });
    expect(subsCreated).toHaveLength(1);
    expect(subsCreated[0]!.items).toEqual([{ price: "price_uk" }]);
    expect((subsCreated[0]!.metadata as Record<string, string>).tierId).toBe(ukId);
    // Still a student until the renewal that subscription takes.
    expect((await tierOf(m.id)).slug).toBe("student");
  });

  it("an overdue 'Renew now' with a move waiting is bought on the new tier, and the activation applies the move", async () => {
    // Their year ran out four days ago; the move was made while it ran.
    const m = await aStudent({ periodEnd: new Date(Date.now() + 10 * DAY) });
    await membership.changeMembershipTier(admin, m.id, { toSlug: "uk-member" });
    await db.update(schema.memberships).set({ currentPeriodEnd: new Date(Date.now() - 4 * DAY) }).where(eq(schema.memberships.memberId, m.id));

    const res = await membership.startJoin({ id: m.id, role: "member" }, { tierSlug: "student" }, { baseUrl: "https://harbour.test" });
    expect(res.ok).toBe(true);
    expect(sessionsCreated).toHaveLength(1);
    expect(JSON.stringify(sessionsCreated[0])).toContain("price_uk");
    expect(JSON.stringify(sessionsCreated[0])).not.toContain("price_student");
    // The Session carries the waiting tier, which the activation reads back.
    const sessionTier = (sessionsCreated[0]!.metadata as Record<string, string>).tierId;
    expect(sessionTier).toBe(ukId);

    await stripe.applySettlement({ kind: "activate_membership", subscriptionId: "sub_new", customerId: "cus_new", memberId: m.id, tierId: sessionTier!, rejoinMemberId: null, rejoinMarketingOptIn: false, occurredAt: new Date() });
    const r = await tierOf(m.id);
    expect(r.slug).toBe("uk-member");
    expect(r.pendingId).toBeNull();
    const history = await db.select().from(schema.membershipTierChanges).where(and(eq(schema.membershipTierChanges.memberId, m.id), eq(schema.membershipTierChanges.toTierId, ukId)));
    expect(history).toHaveLength(1);
  });
});
