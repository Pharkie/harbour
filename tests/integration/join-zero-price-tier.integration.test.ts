import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * NOBODY JOINS A TIER THAT COSTS NOTHING, from the join end.
 *
 * The state it needs is one the office is TOLD to create: decision 10 says a
 * free tier is entered as 0. A 0/"year" tier with a billing interval, still
 * naming a live Stripe Price at last year's amount, would pass a guard of
 * `no keys || no price id`: /membership would render "Free" (`tierPrice(0)`)
 * and Checkout would charge £50.
 *
 * The row here is arranged by INSERT rather than through `updateTier`, on
 * purpose: the office cannot reach this state by saving, so the only honest
 * way to test the guard is to write the row directly. It is also exactly what
 * a database restored from an older Harbour can hold.
 *
 * 🛑 STRIPE IS FAKED AND NEVER CALLED. Reaching `checkout.sessions.create` at
 * all is the failure these tests exist to catch, so the fake records it.
 */
const created: unknown[] = [];

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: class extends Error {} };
    checkout = {
      sessions: {
        create: async (params: unknown) => {
          created.push(params);
          return { id: "cs_fake", url: "https://checkout.stripe.test/session" };
        },
      },
    };
  }
  return { default: FakeStripe };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("joining a tier priced at nothing (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let membership: typeof import("../../src/services/membership.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let freeTierId: string;
  let paidTierId: string;

  beforeAll(async () => {
    // Before the service modules load: services/stripe.ts reads the key once, at
    // module scope. Keys LIVE is the whole point — a dormant Stripe refuses
    // every join anyway and would prove nothing.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    membership = await import("../../src/services/membership.js");
    stripe = await import("../../src/services/stripe.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    created.length = 0;
    const [free] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "free-tier", name: "Free tier", pricePennies: 0, billingInterval: "year", stripePriceId: "price_uk_50", stripeProductId: "prod_uk" })
      .returning();
    freeTierId = free!.id;
    const [paid] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk_50", stripeProductId: "prod_uk" })
      .returning();
    paidTierId = paid!.id;
  });

  const join = (tierSlug: string) =>
    membership.startJoin(
      null,
      { tierSlug, firstName: "Jo", lastName: "Iner", email: `joiner-${tierSlug}@example.org`, password: "correct horse battery staple" },
      { baseUrl: "http://localhost:4321" },
    );

  it("refuses the join outright, and reaches no Checkout at all", async () => {
    const result = await join("free-tier");
    expect(result).toEqual({ ok: false, reason: "bad_tier" });
    expect(created).toEqual([]);
  });

  it("writes nothing — no member, no membership, no half-account to recover", async () => {
    await join("free-tier");
    expect(await db.select().from(schema.members)).toEqual([]);
    expect(await db.select().from(schema.memberships)).toEqual([]);
  });

  it("still lets an ordinary tier through, so the guard is about the price and nothing else", async () => {
    const result = await join("uk-member");
    expect(result.ok).toBe(true);
    expect(created).toHaveLength(1);
  });

  it("refuses at the till too, where the money is", async () => {
    // The second half of the guard. `createMembershipCheckout` is handed a Price
    // id and a tier id, and only the tier can settle what the amount should be —
    // so a caller that skipped `startJoin` (or a Price id from anywhere else)
    // still cannot open a subscription on a tier that bills nothing.
    const [member] = await db.insert(schema.members).values({ email: "till@example.org", firstName: "A", lastName: "B" }).returning();
    const out = await stripe.createMembershipCheckout({
      memberId: member!.id,
      tierId: freeTierId,
      stripePriceId: "price_uk_50",
      successUrl: "http://localhost:4321/account",
      cancelUrl: "http://localhost:4321/membership",
    });
    expect(out).toEqual({ ok: false, reason: "not_billable" });
    expect(created).toEqual([]);
  });

  it("opens one for a tier that does bill", async () => {
    const [member] = await db.insert(schema.members).values({ email: "till2@example.org", firstName: "A", lastName: "B" }).returning();
    const out = await stripe.createMembershipCheckout({
      memberId: member!.id,
      tierId: paidTierId,
      stripePriceId: "price_uk_50",
      successUrl: "http://localhost:4321/account",
      cancelUrl: "http://localhost:4321/membership",
    });
    expect(out).toEqual({ ok: true, url: "https://checkout.stripe.test/session" });
  });
});
