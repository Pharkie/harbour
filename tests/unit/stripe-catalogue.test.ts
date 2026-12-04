import { beforeEach, describe, expect, it } from "vitest";

import {
  retireTierCatalogue,
  syncTierCatalogue,
  TIER_SLUG_METADATA_KEY,
  type CatalogueClient,
  type CataloguePrice,
  type CatalogueProduct,
  type CatalogueTier,
} from "../../src/services/stripe-catalogue.js";

/**
 * HARBOUR OWNS THE STRIPE CATALOGUE — the decisions, with a fake Stripe.
 *
 * 🛑 NOT ONE OF THESE TESTS TOUCHES A REAL STRIPE ACCOUNT, and that is the whole
 * reason `syncTierCatalogue` takes a client rather than reaching for one. Every
 * branch below is a decision about somebody's live catalogue — create a Product,
 * adopt a Price that is already right, make a new Price and deactivate the one it
 * replaces — and each of those is unobservable in production until it has already
 * happened. A fake is the only place they can be exercised before the fact.
 *
 * The fake records calls in order, so a test can assert what was NOT done: the
 * no-op cases are the ones a plausible wrong implementation gets wrong, by
 * cheerfully creating a second Price every time somebody saves a tier.
 */

type Call = { method: string; args: unknown[] };

function fakeStripe(seed: { products?: CatalogueProduct[]; prices?: (CataloguePrice & { product: string })[] } = {}) {
  const products = new Map<string, CatalogueProduct>((seed.products ?? []).map((p) => [p.id, p]));
  const prices = new Map<string, CataloguePrice & { product: string }>((seed.prices ?? []).map((p) => [p.id, p]));
  const calls: Call[] = [];
  let n = 0;

  const missing = (msg: string) => Object.assign(new Error(msg), { code: "resource_missing", statusCode: 404 });

  const client: CatalogueClient = {
    products: {
      create: async (params) => {
        calls.push({ method: "products.create", args: [params] });
        const made: CatalogueProduct = { id: `prod_new${++n}`, name: params.name, active: true };
        products.set(made.id, made);
        return made;
      },
      retrieve: async (id) => {
        calls.push({ method: "products.retrieve", args: [id] });
        const found = products.get(id);
        if (!found) throw missing(`No such product: '${id}'`);
        return found;
      },
      update: async (id, params) => {
        calls.push({ method: "products.update", args: [id, params] });
        const found = products.get(id)!;
        const next = { ...found, ...(params.name ? { name: params.name } : {}), ...(params.active === undefined ? {} : { active: params.active }) };
        products.set(id, next);
        return next;
      },
    },
    prices: {
      list: async (params) => {
        calls.push({ method: "prices.list", args: [params] });
        return { data: [...prices.values()].filter((p) => p.product === params.product && p.active === params.active) };
      },
      retrieve: async (id) => {
        calls.push({ method: "prices.retrieve", args: [id] });
        const found = prices.get(id);
        if (!found) throw missing(`No such price: '${id}'`);
        return found;
      },
      create: async (params) => {
        calls.push({ method: "prices.create", args: [params] });
        const made = {
          id: `price_new${++n}`,
          active: true,
          unit_amount: params.unit_amount,
          currency: params.currency,
          recurring: { interval: params.recurring.interval },
          product: params.product,
          // Carried through, because it is what step 3 recognises its own work
          // by. A fake that dropped it would let a sweep that never fires pass.
          metadata: params.metadata,
        };
        prices.set(made.id, made);
        return made;
      },
      update: async (id, params) => {
        calls.push({ method: "prices.update", args: [id, params] });
        const found = prices.get(id)!;
        const next = { ...found, active: params.active };
        prices.set(id, next);
        return next;
      },
    },
  };
  return { client, calls, products, prices, methods: () => calls.map((c) => c.method) };
}

const tier = (over: Partial<CatalogueTier> = {}): CatalogueTier => ({
  slug: "uk-member",
  name: "UK member",
  pricePennies: 5000,
  currency: "gbp",
  billingInterval: "year",
  stripeProductId: null,
  stripePriceId: null,
  ...over,
});

const price = (over: Partial<CataloguePrice & { product: string }> = {}): CataloguePrice & { product: string } => ({
  id: "price_uk_v1",
  active: true,
  unit_amount: 5000,
  currency: "gbp",
  recurring: { interval: "year" },
  product: "prod_uk",
  ...over,
});

const product = (over: Partial<CatalogueProduct> = {}): CatalogueProduct => ({ id: "prod_uk", name: "UK member", active: true, ...over });

describe("the tier catalogue — creating what is not there", () => {
  it("makes a Product and a recurring yearly GBP Price for a tier that has neither", async () => {
    const s = fakeStripe();
    const result = await syncTierCatalogue(tier(), s.client);

    expect(result.productCreated).toBe(true);
    expect(result.priceCreated).toBe(true);
    expect(result.archivedPriceIds).toEqual([]);

    expect(s.calls[0]).toEqual({ method: "products.create", args: [{ name: "UK member", metadata: { [TIER_SLUG_METADATA_KEY]: "uk-member" } }] });
    // 🛑 THE PRICE'S SHAPE IS THE ASSERTION. A membership Price that is not
    // recurring, or not in pence, or not GBP, is a Price `stripe:check` reports
    // as broken and a join that fails at the till.
    expect(s.calls.find((c) => c.method === "prices.create")!.args[0]).toMatchObject({
      product: result.productId,
      unit_amount: 5000,
      currency: "gbp",
      recurring: { interval: "year" },
    });
  });

  it("stamps the tier's slug on the Product, so the Dashboard points back at the row", async () => {
    const s = fakeStripe();
    await syncTierCatalogue(tier({ slug: "international" }), s.client);
    expect(s.calls[0]!.args[0]).toMatchObject({ metadata: { harbour_tier_slug: "international" } });
  });

  it("creates a fresh Product when the stored id belongs to the other mode — the cut-over path", async () => {
    // The whole catalogue is built in test mode first, so at go-live every tier
    // carries a `prod_…` a live key has never heard of. That must create the live
    // Product rather than stop the run.
    const s = fakeStripe();
    const result = await syncTierCatalogue(tier({ stripeProductId: "prod_from_test_mode" }), s.client);
    expect(s.methods()).toContain("products.retrieve");
    expect(result.productCreated).toBe(true);
    expect(result.productId).not.toBe("prod_from_test_mode");
  });

  it("does NOT invent a second Product when Stripe merely had a bad minute", async () => {
    const s = fakeStripe();
    const boom = Object.assign(new Error("Gateway timeout"), { statusCode: 502 });
    const client: CatalogueClient = { ...s.client, products: { ...s.client.products, retrieve: async () => Promise.reject(boom) } };
    await expect(syncTierCatalogue(tier({ stripeProductId: "prod_uk" }), client)).rejects.toThrow(/Gateway timeout/);
  });
});

describe("the tier catalogue — leaving alone what is already right", () => {
  it("writes nothing when Stripe already says what Harbour says", async () => {
    const s = fakeStripe({ products: [product()], prices: [price()] });
    const result = await syncTierCatalogue(tier({ stripeProductId: "prod_uk", stripePriceId: "price_uk_v1" }), s.client);

    expect(result).toMatchObject({ productId: "prod_uk", priceId: "price_uk_v1", productCreated: false, productUpdated: false, priceCreated: false, archivedPriceIds: [] });
    // 🛑 THE POINT OF THE TEST: reads only. A sync that created a Price every
    // time somebody pressed Save would pass every other test in this file.
    expect(s.methods()).toEqual(["products.retrieve", "prices.list"]);
  });

  it("adopts a matching Price the tier had lost the id of, rather than making a duplicate", async () => {
    // The state a run that died between `prices.create` and the database write
    // leaves behind.
    const s = fakeStripe({ products: [product()], prices: [price({ id: "price_orphan" })] });
    const result = await syncTierCatalogue(tier({ stripeProductId: "prod_uk", stripePriceId: null }), s.client);
    expect(result.priceId).toBe("price_orphan");
    expect(result.priceCreated).toBe(false);
    expect(s.methods()).not.toContain("prices.create");
  });

  it("ignores an archived Price at the right amount and makes a live one", async () => {
    const s = fakeStripe({ products: [product()], prices: [price({ id: "price_old", active: false })] });
    const result = await syncTierCatalogue(tier({ stripeProductId: "prod_uk", stripePriceId: null }), s.client);
    expect(result.priceCreated).toBe(true);
    expect(result.priceId).not.toBe("price_old");
  });
});

describe("the tier catalogue — a price that changed", () => {
  it("makes a NEW Price and deactivates the one it replaces", async () => {
    const s = fakeStripe({ products: [product()], prices: [price({ id: "price_uk_v1", unit_amount: 5000 })] });
    const result = await syncTierCatalogue(tier({ pricePennies: 5500, stripeProductId: "prod_uk", stripePriceId: "price_uk_v1" }), s.client);

    expect(result.priceCreated).toBe(true);
    expect(result.archivedPriceIds).toEqual(["price_uk_v1"]);
    expect(s.prices.get(result.priceId)!.unit_amount).toBe(5500);
    // 🛑 Stripe's own recipe, in order: create the new one, switch to it, then
    // deactivate the old. Deactivating first would leave a window with no
    // billable Price on the tier at all.
    const order = s.methods();
    expect(order.indexOf("prices.create")).toBeLessThan(order.indexOf("prices.update"));
    expect(s.calls.at(-1)).toEqual({ method: "prices.update", args: ["price_uk_v1", { active: false }] });
  });

  it("leaves the tier's Price id pointing at the new Price, which is what stripe:reprice reads", async () => {
    // `repriceSubscriptions` moves every straggling subscription onto
    // `tier.stripePriceId`, so this column must be the NEW Price.
    const s = fakeStripe({ products: [product()], prices: [price()] });
    const result = await syncTierCatalogue(tier({ pricePennies: 6000, stripeProductId: "prod_uk", stripePriceId: "price_uk_v1" }), s.client);
    expect(result.priceId).not.toBe("price_uk_v1");
    expect(s.prices.get(result.priceId)!.active).toBe(true);
  });

  it("archives nothing when the tier's old Price is not one Stripe still lists as active", async () => {
    // Somebody archived it in the Dashboard already, or it is from the other
    // mode. Either way there is nothing to deactivate and nothing to report.
    const s = fakeStripe({ products: [product()], prices: [price({ id: "price_gone", active: false })] });
    const result = await syncTierCatalogue(tier({ pricePennies: 5500, stripeProductId: "prod_uk", stripePriceId: "price_gone" }), s.client);
    expect(result.archivedPriceIds).toEqual([]);
    expect(s.methods()).not.toContain("prices.update");
  });

  it("leaves another active Price on the Product alone — it may be somebody's deliberate rate", async () => {
    const s = fakeStripe({ products: [product()], prices: [price({ id: "price_uk_v1" }), price({ id: "price_promo", unit_amount: 100 })] });
    const result = await syncTierCatalogue(tier({ pricePennies: 5500, stripeProductId: "prod_uk", stripePriceId: "price_uk_v1" }), s.client);
    expect(result.archivedPriceIds).toEqual(["price_uk_v1"]);
    expect(s.prices.get("price_promo")!.active).toBe(true);
  });
});

describe("the tier catalogue — a tier that was renamed", () => {
  it("renames the Product, so the line on a member's invoice is the Society's word", async () => {
    const s = fakeStripe({ products: [product()], prices: [price()] });
    const result = await syncTierCatalogue(tier({ name: "UK membership", stripeProductId: "prod_uk", stripePriceId: "price_uk_v1" }), s.client);
    expect(result.productUpdated).toBe(true);
    expect(result.priceCreated).toBe(false);
    expect(s.products.get("prod_uk")!.name).toBe("UK membership");
  });

  it("brings an archived Product back, so a tier restored in Harbour can take joins again", async () => {
    const s = fakeStripe({ products: [product({ active: false })], prices: [price()] });
    await syncTierCatalogue(tier({ stripeProductId: "prod_uk", stripePriceId: "price_uk_v1" }), s.client);
    expect(s.products.get("prod_uk")!.active).toBe(true);
  });
});

describe("the tier catalogue — what it must never touch", () => {
  let s: ReturnType<typeof fakeStripe>;
  beforeEach(() => {
    s = fakeStripe();
  });

  it("refuses a granted tier outright — Life is awarded, never sold", async () => {
    await expect(syncTierCatalogue(tier({ name: "Life member", slug: "life", pricePennies: 0, billingInterval: null }), s.client)).rejects.toThrow(/not billable/i);
    expect(s.calls).toEqual([]);
  });

  it("refuses a tier priced at nothing, which is granted in all but name", async () => {
    // `tierNeverExpires`: a tier that bills nothing is exempt from lapsing and
    // from auto-archive, so nobody on it has a subscription to price.
    await expect(syncTierCatalogue(tier({ pricePennies: 0 }), s.client)).rejects.toThrow(/not billable/i);
    expect(s.calls).toEqual([]);
  });

  it("still prices a tier that gives a first year away — the offer is not the price", async () => {
    // The student tier's free year is `introductory_free_months`, and the tier
    // keeps its real price for year two. Nothing about the offer reaches Stripe.
    const result = await syncTierCatalogue(tier({ slug: "student", name: "Student member", pricePennies: 3500 }), s.client);
    expect(result.priceCreated).toBe(true);
    expect(s.calls.find((c) => c.method === "prices.create")!.args[0]).toMatchObject({ unit_amount: 3500 });
  });
});

/**
 * 🛑 A PRICE FROM BEFORE HARBOUR OWNED THE CATALOGUE KEEPS ITS OWN PRODUCT.
 * `stripe:check`'s fix for "names a Price but no Product" says `stripe:setup`
 * "adopts the Price's own Product and stores it", and the sync must do exactly
 * that. Creating a SECOND Product instead leaves the tier on a duplicate Price
 * at the same amount, with the original still active on the original Product
 * and nothing able to deactivate it, because step 3 only looks at the new
 * Product's list.
 */
describe("the tier catalogue — a Price from before Harbour owned the catalogue", () => {
  it("adopts the Price's own Product rather than making a second one", async () => {
    const s = fakeStripe({ products: [product()], prices: [price()] });
    const result = await syncTierCatalogue(tier({ stripeProductId: null, stripePriceId: "price_uk_v1" }), s.client);

    expect(result.productId).toBe("prod_uk");
    expect(result.productAdopted).toBe(true);
    expect(result.productCreated).toBe(false);
    expect(s.methods()).not.toContain("products.create");
  });

  it("then finds the Price already under it, so nothing is duplicated at all", async () => {
    const s = fakeStripe({ products: [product()], prices: [price()] });
    const result = await syncTierCatalogue(tier({ stripeProductId: null, stripePriceId: "price_uk_v1" }), s.client);

    expect(result.priceId).toBe("price_uk_v1");
    expect(result.priceCreated).toBe(false);
    expect(s.prices.get("price_uk_v1")!.active).toBe(true);
    expect([...s.prices.keys()]).toEqual(["price_uk_v1"]);
  });

  it("supersedes it properly when the amount has moved, on the ONE Product", async () => {
    // The failure this replaces left £50 and £55 both active, on two Products.
    const s = fakeStripe({ products: [product()], prices: [price()] });
    const result = await syncTierCatalogue(tier({ pricePennies: 5500, stripeProductId: null, stripePriceId: "price_uk_v1" }), s.client);

    expect(result.productId).toBe("prod_uk");
    expect(result.archivedPriceIds).toEqual(["price_uk_v1"]);
    expect(s.prices.get("price_uk_v1")!.active).toBe(false);
    expect(s.prices.get(result.priceId)).toMatchObject({ product: "prod_uk", unit_amount: 5500, active: true });
  });

  it("makes a fresh Product when the Price id is from the other mode", async () => {
    // The cut-over path again, from the other end: a `price_…` a live key has
    // never heard of adopts nothing and must not stop the run.
    const s = fakeStripe();
    const result = await syncTierCatalogue(tier({ stripeProductId: null, stripePriceId: "price_from_test_mode" }), s.client);
    expect(result.productCreated).toBe(true);
    expect(result.productAdopted).toBe(false);
  });
});

/**
 * 🛑 A PRICE HARBOUR MADE FOR THIS TIER IS SUPERSEDED EVEN WHEN THE ROW HAS
 * STOPPED NAMING IT. A price change nulls `stripe_price_id` in the same UPDATE,
 * so a sync that failed and is retried by pressing Save arrives
 * with nothing to supersede — and the old amount would stay open for new
 * subscriptions for ever. `harbour_tier_slug` on the Price is what survives it.
 */
describe("the tier catalogue — a Price the row has stopped naming", () => {
  it("deactivates the Price it made for this tier at the old amount", async () => {
    const s = fakeStripe({ products: [product()], prices: [price({ metadata: { [TIER_SLUG_METADATA_KEY]: "uk-member" } })] });
    const result = await syncTierCatalogue(tier({ pricePennies: 5500, stripeProductId: "prod_uk", stripePriceId: null }), s.client);

    expect(result.priceCreated).toBe(true);
    expect(result.archivedPriceIds).toEqual(["price_uk_v1"]);
    expect(s.prices.get("price_uk_v1")!.active).toBe(false);
  });

  it("still leaves a Price it did NOT make alone", async () => {
    // The promotional rate somebody set up in the Dashboard carries no metadata
    // of ours, and archiving it would be Harbour reaching past what it owns.
    const s = fakeStripe({ products: [product()], prices: [price({ id: "price_promo", unit_amount: 100 })] });
    const result = await syncTierCatalogue(tier({ pricePennies: 5500, stripeProductId: "prod_uk", stripePriceId: null }), s.client);

    expect(result.archivedPriceIds).toEqual([]);
    expect(s.prices.get("price_promo")!.active).toBe(true);
  });

  it("leaves another tier's Price alone, metadata and all", async () => {
    const s = fakeStripe({ products: [product()], prices: [price({ id: "price_student", metadata: { [TIER_SLUG_METADATA_KEY]: "student" } })] });
    const result = await syncTierCatalogue(tier({ pricePennies: 5500, stripeProductId: "prod_uk", stripePriceId: null }), s.client);

    expect(result.archivedPriceIds).toEqual([]);
    expect(s.prices.get("price_student")!.active).toBe(true);
  });
});

/**
 * 🛑 £0 IS A STATE THE OFFICE IS TOLD TO REACH. A sync that did nothing at £0
 * would leave the row a live Price at the old amount while /membership
 * rendered "Free" and Checkout charged £35. Retiring is the answer, and the
 * two halves of it are here.
 */
describe("the tier catalogue — a tier that stopped being billable", () => {
  it("deactivates the Price the tier named, and reports both ids as cleared", async () => {
    const s = fakeStripe({ products: [product()], prices: [price()] });
    const result = await retireTierCatalogue(tier({ pricePennies: 0, stripeProductId: "prod_uk", stripePriceId: "price_uk_v1" }), s.client);

    expect(result).toEqual({ retired: true, archivedPriceId: "price_uk_v1", clearedPriceId: "price_uk_v1", clearedProductId: "prod_uk" });
    expect(s.prices.get("price_uk_v1")!.active).toBe(false);
  });

  it("leaves the Product alone in Stripe — another Price may hang off it", async () => {
    const s = fakeStripe({ products: [product()], prices: [price()] });
    await retireTierCatalogue(tier({ pricePennies: 0, stripeProductId: "prod_uk", stripePriceId: "price_uk_v1" }), s.client);
    expect(s.products.get("prod_uk")!.active).toBe(true);
    expect(s.methods()).not.toContain("products.update");
  });

  it("writes nothing when there is no Price to take away", async () => {
    // Life, every time. It has never had a Stripe object and must not acquire
    // one on the way to being told it has none.
    const s = fakeStripe();
    const result = await retireTierCatalogue(tier({ name: "Life member", slug: "life", pricePennies: 0, billingInterval: null }), s.client);
    expect(result.archivedPriceId).toBeNull();
    expect(s.calls).toEqual([]);
  });

  it("clears the row's ids even when the Price is already archived in Stripe", async () => {
    const s = fakeStripe({ products: [product()], prices: [price({ active: false })] });
    const result = await retireTierCatalogue(tier({ pricePennies: 0, stripeProductId: "prod_uk", stripePriceId: "price_uk_v1" }), s.client);

    expect(result.archivedPriceId).toBeNull();
    expect(result.clearedPriceId).toBe("price_uk_v1");
    expect(s.methods()).not.toContain("prices.update");
  });

  it("does not fall over on a Price id Stripe has never heard of", async () => {
    const s = fakeStripe();
    const result = await retireTierCatalogue(tier({ pricePennies: 0, stripeProductId: "prod_uk", stripePriceId: "price_from_test_mode" }), s.client);
    expect(result.archivedPriceId).toBeNull();
    expect(result.clearedProductId).toBe("prod_uk");
  });
});
