import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * SAVING A TIER PUTS STRIPE IN STEP — end to end through the service.
 *
 * docs/membership-tiers.md: a membership tier
 * is defined once, in Harbour. `tests/unit/stripe-catalogue.test.ts` pins the
 * decisions; this pins the wiring — that `updateTier` reaches the catalogue at
 * all, and that what comes back is written to the two columns the rest of
 * Harbour reads.
 *
 * 🛑 THE STRIPE CLIENT IS A FAKE. Nothing here reaches a real account, and the
 * key is a stub that only has to satisfy `isStripeConfigured()`.
 */
const calls: { method: string; args: unknown[] }[] = [];
const products = new Map<string, { id: string; name: string; active: boolean }>();
const prices = new Map<string, { id: string; product: string; active: boolean; unit_amount: number; currency: string; recurring: { interval: string }; metadata?: Record<string, string> }>();
let made = 0;
/** Set by the one test that asks what happens when Stripe refuses. A flag rather
 *  than a spy: the fake IS the seam, and reaching past it to stub a Map is how a
 *  test comes to assert something about JavaScript instead of about Harbour. */
let refuseNextWrite = false;

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: class extends Error {} };
    products = {
      create: async (p: { name: string; metadata: Record<string, string> }) => {
        calls.push({ method: "products.create", args: [p] });
        if (refuseNextWrite) throw new Error("Stripe is down");
        const row = { id: `prod_${++made}`, name: p.name, active: true };
        products.set(row.id, row);
        return row;
      },
      retrieve: async (id: string) => {
        calls.push({ method: "products.retrieve", args: [id] });
        const row = products.get(id);
        if (!row) throw Object.assign(new Error(`No such product: '${id}'`), { code: "resource_missing", statusCode: 404 });
        return row;
      },
      update: async (id: string, p: { name?: string; active?: boolean }) => {
        calls.push({ method: "products.update", args: [id, p] });
        const row = { ...products.get(id)!, ...(p.name ? { name: p.name } : {}) , ...(p.active === undefined ? {} : { active: p.active }) };
        products.set(id, row);
        return row;
      },
    };
    prices = {
      list: async (p: { product: string; active: boolean }) => {
        calls.push({ method: "prices.list", args: [p] });
        return { data: [...prices.values()].filter((x) => x.product === p.product && x.active === p.active) };
      },
      retrieve: async (id: string) => {
        calls.push({ method: "prices.retrieve", args: [id] });
        const row = prices.get(id);
        if (!row) throw Object.assign(new Error(`No such price: '${id}'`), { code: "resource_missing", statusCode: 404 });
        return row;
      },
      create: async (p: { product: string; unit_amount: number; currency: string; recurring: { interval: string }; metadata: Record<string, string> }) => {
        calls.push({ method: "prices.create", args: [p] });
        if (refuseNextWrite) throw new Error("Stripe is down");
        const row = { id: `price_${++made}`, product: p.product, active: true, unit_amount: p.unit_amount, currency: p.currency, recurring: p.recurring, metadata: p.metadata };
        prices.set(row.id, row);
        return row;
      },
      update: async (id: string, p: { active: boolean }) => {
        calls.push({ method: "prices.update", args: [id, p] });
        const row = { ...prices.get(id)!, active: p.active };
        prices.set(id, row);
        return row;
      },
    };
  }
  return { default: FakeStripe };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("a tier defines its Stripe catalogue (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let tiers: typeof import("../../src/services/membership-tiers.js");
  let superadmin: { id: string; role: "superadmin" };

  beforeAll(async () => {
    // Before the service modules load: services/stripe.ts reads the key once, at
    // module scope, and `isStripeConfigured()` is what every gate below asks.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    tiers = await import("../../src/services/membership-tiers.js");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    calls.length = 0;
    products.clear();
    prices.clear();
    made = 0;
    refuseNextWrite = false;
    const [staff] = await db.insert(schema.members).values({ email: "boss@example.org", firstName: "Sue", lastName: "Perry" }).returning();
    superadmin = { id: staff!.id, role: "superadmin" };
  });

  const row = async (id: string) => (await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.id, id)))[0]!;

  it("creates the Product and the Price when the tier is added, and stores both ids", async () => {
    const tier = await tiers.createTier(superadmin, { name: "UK member", pricePennies: 5000, billingInterval: "year" });

    const saved = await row(tier.id);
    expect(saved.stripeProductId).toMatch(/^prod_/);
    expect(saved.stripePriceId).toMatch(/^price_/);
    expect(prices.get(saved.stripePriceId!)).toMatchObject({ unit_amount: 5000, currency: "gbp", recurring: { interval: "year" }, active: true });
    // The screen reads the row back, so the ids are on the response too — this is
    // what `tierStripeCatalogueFact` states in place of a box to paste into.
    expect(tier.stripePriceId).toBe(saved.stripePriceId);
    expect(tier.stripeProductId).toBe(saved.stripeProductId);
  });

  it("never gives the granted tier a Price", async () => {
    // Life is awarded, never sold. A subscription on it would be a mandate for a
    // membership the Society gave away.
    const life = await tiers.createTier(superadmin, { name: "Life member", pricePennies: 0, billingInterval: null });
    const saved = await row(life.id);
    expect(saved.stripePriceId).toBeNull();
    expect(saved.stripeProductId).toBeNull();
    expect(calls).toEqual([]);
  });

  it("makes a new Price when the amount changes, archives the old one, and leaves the Product alone", async () => {
    const tier = await tiers.createTier(superadmin, { name: "UK member", pricePennies: 5000, billingInterval: "year" });
    const first = await row(tier.id);

    const after = await tiers.updateTier(superadmin, tier.id, { pricePennies: 5500 });
    const second = await row(tier.id);

    expect(second.stripeProductId).toBe(first.stripeProductId);
    expect(second.stripePriceId).not.toBe(first.stripePriceId);
    expect(after.stripePriceId).toBe(second.stripePriceId);
    expect(prices.get(second.stripePriceId!)).toMatchObject({ unit_amount: 5500, active: true });
    // 🛑 DEACTIVATED, NOT DELETED — and it goes on renewing everyone already on
    // it. Stripe: "If you archive a price, any existing subscriptions that use
    // the price remain active until they're canceled." What it stops is a NEW
    // subscription on a rate the Society has moved off.
    expect(prices.get(first.stripePriceId!)!.active).toBe(false);
  });

  it("renames the Product when the tier is renamed, without touching the Price", async () => {
    const tier = await tiers.createTier(superadmin, { name: "UK member", pricePennies: 5000, billingInterval: "year" });
    const before = await row(tier.id);
    calls.length = 0;

    await tiers.updateTier(superadmin, tier.id, { name: "UK membership" });

    expect(products.get(before.stripeProductId!)!.name).toBe("UK membership");
    expect((await row(tier.id)).stripePriceId).toBe(before.stripePriceId);
    expect(calls.map((c) => c.method)).not.toContain("prices.create");
  });

  it("writes nothing to Stripe when the tier is saved unchanged", async () => {
    const tier = await tiers.createTier(superadmin, { name: "UK member", pricePennies: 5000, billingInterval: "year" });
    calls.length = 0;
    await tiers.updateTier(superadmin, tier.id, { name: "UK member", pricePennies: 5000 });
    // Reads only. A sync that created a Price on every save would double the
    // Society's catalogue in a week of ordinary editing.
    expect(calls.map((c) => c.method)).toEqual(["products.retrieve", "prices.list"]);
  });

  it("keeps the tier when Stripe refuses, and stops naming a Price that charges the old amount", async () => {
    // 🛑 THE ROW IS ALREADY SAVED, and a payment provider having a bad minute
    // must not lose the office's edit — the house policy Stripe follows
    // everywhere else in this codebase. What the failure buys is a sentence.
    const tier = await tiers.createTier(superadmin, { name: "UK member", pricePennies: 5000, billingInterval: "year" });
    const before = await row(tier.id);

    refuseNextWrite = true;
    await expect(tiers.updateTier(superadmin, tier.id, { pricePennies: 7000 })).rejects.toThrow(/The tier was saved\. Stripe would not take the change: Stripe is down/);

    const after = await row(tier.id);
    expect(after.pricePennies).toBe(7000);
    // 🛑 AND IT NAMES NO PRICE AT ALL. Keeping the old id would let /membership
    // quote £70 while Checkout took £50 from every joiner until somebody pressed
    // Save again. Null is the honest state: Harbour has no Price at £70 yet, and
    // `startJoin` refuses with `payments_not_live` rather than charging the
    // wrong money.
    expect(after.stripePriceId).toBeNull();
    // The Price itself is untouched in Stripe — the members already on it go on
    // renewing at the rate they agreed (decision 2).
    expect(prices.get(before.stripePriceId!)!.active).toBe(true);

    // …and saving again, with nothing left to change, is the retry. This is why
    // the sync runs on every save rather than only when a column moved.
    refuseNextWrite = false;
    const fixed = await tiers.updateTier(superadmin, tier.id, {});
    expect(fixed.stripePriceId).not.toBe(before.stripePriceId);
    expect(prices.get(fixed.stripePriceId!)).toMatchObject({ unit_amount: 7000, active: true });
    // 🛑 AND THE RETRY STILL SUPERSEDES THE OLD PRICE, which the row can no
    // longer name. `harbour_tier_slug` on the Price is what survives the id
    // being nulled — without it, £50 would stay open for new subscriptions for
    // ever.
    expect(prices.get(before.stripePriceId!)!.active).toBe(false);
  });

  it("takes the Price away when the office prices the tier at nothing", async () => {
    // 🛑 A FREE TIER, at the service layer. Decision 10 tells the office to type
    // 0 to make a tier free. The tier then stops being billable, and a row that
    // went on naming a live Price at £50 would render "Free" on /membership
    // while Checkout charged £50.
    const tier = await tiers.createTier(superadmin, { name: "UK member", pricePennies: 5000, billingInterval: "year" });
    const before = await row(tier.id);

    const after = await tiers.updateTier(superadmin, tier.id, { pricePennies: 0 });

    expect(after.stripePriceId).toBeNull();
    expect(after.stripeProductId).toBeNull();
    const saved = await row(tier.id);
    expect(saved.stripePriceId).toBeNull();
    expect(saved.stripeProductId).toBeNull();
    // Deactivated, so nobody can start a subscription on it — and it is the ONE
    // act: the Product is left alone, because another Price could hang off it.
    expect(prices.get(before.stripePriceId!)!.active).toBe(false);
    expect(products.get(before.stripeProductId!)!.active).toBe(true);
  });

  it("gives it a Price again when the office puts the price back", async () => {
    // The other half of the same act. A new Product, because the row's link to
    // the old one went with the retirement — stated in `retireTierCatalogue`.
    const tier = await tiers.createTier(superadmin, { name: "UK member", pricePennies: 5000, billingInterval: "year" });
    await tiers.updateTier(superadmin, tier.id, { pricePennies: 0 });
    const restored = await tiers.updateTier(superadmin, tier.id, { pricePennies: 5000 });

    expect(restored.stripePriceId).toMatch(/^price_/);
    expect(prices.get(restored.stripePriceId!)).toMatchObject({ unit_amount: 5000, active: true });
  });

  it("takes nothing away from the granted tier, which never had any of it", async () => {
    // Life reaches the retirement path on every save now, and must still make no
    // Stripe call whatsoever.
    const life = await tiers.createTier(superadmin, { name: "Life member", pricePennies: 0, billingInterval: null });
    calls.length = 0;
    await tiers.updateTier(superadmin, life.id, { name: "Life membership" });
    expect(calls).toEqual([]);
    expect((await row(life.id)).stripePriceId).toBeNull();
  });
});
