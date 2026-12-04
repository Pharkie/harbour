import { asc, eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { membershipTiers } from "../db/schema/index.js";
import { tierIsBillable } from "../lib/membership-tiers.js";
import { getStripe, isStripeConfigured } from "./stripe.js";

/**
 * Harbour owns the Stripe catalogue: a billable tier saved in Harbour is the
 * definition, and this module makes Stripe match it (one Product per tier, one
 * active recurring Price at the tier's own amount, and a rename that reaches
 * the Product). Two catalogues kept in step by hand could disagree invisibly:
 * a tier reading £50 on /membership while Stripe charged £35.
 *
 * A SEPARATE MODULE FROM services/stripe.ts: that file is the money path
 * (Checkout, refunds, webhook settlement); this is catalogue administration,
 * called from one admin screen and one attended script.
 *
 * ── What it will not do ──────────────────────────────────────────────────────
 *
 * 🛑 IT NEVER TOUCHES A SUBSCRIPTION. Changing a tier's price creates a new
 * Price and puts it on the tier; every existing subscription goes on billing the
 * immutable Price it was created with until `bun run stripe:reprice` moves it,
 * from the member's next renewal (`repriceSubscriptions` in
 * services/membership-tiers.ts). That stays a decision somebody takes, not a
 * side effect of typing a number.
 *
 * 🛑 IT NEVER TOUCHES A GRANTED TIER. `tierIsBillable` (lib/membership-tiers.ts)
 * is the gate: Life has no billing interval and must never acquire a Price.
 *
 * 🛑 AND IT DOES NOTHING AT ALL WHILE STRIPE IS DORMANT: no calls, no columns
 * written; a tier saves as usual and the screen says the Price will be created
 * once a key is set.
 */

// ── The port ────────────────────────────────────────────────────────────────

/**
 * The slice of Stripe this module uses, named as a type of its own, so the
 * tests hand it a fake and nothing ever calls the real Stripe. Every branch
 * below is a decision about somebody's live catalogue (create, adopt, replace,
 * archive), tested against the shapes Stripe really returns, as with
 * `planSettlement` in services/stripe.ts.
 *
 * It is a structural subset, so the real `Stripe` client satisfies it (see
 * `catalogueClient()` below).
 */
export type CatalogueProduct = { id: string; name: string; active: boolean };
export type CataloguePrice = {
  id: string;
  active: boolean;
  /** Pence. Null for a tiered or metered Price, which a membership must not be. */
  unit_amount: number | null;
  currency: string;
  /** Null for a one-off Price. */
  recurring: { interval: string } | null;
  /** What Harbour stamped on the Price when it made it: `harbour_tier_slug`,
   *  and nothing else. It is how step 3 recognises a Price of its own that the
   *  tier row no longer names. Absent on a Price Harbour did not create, which
   *  the row's own id still covers. */
  metadata?: Record<string, string> | null;
  /** The Product this Price hangs off. Stripe's own field is `string | Product`
   *  and this module never expands it, so what arrives is the id. It is read in
   *  exactly one place — adopting the Product of a Price the tier already names
   *  (step 1 below) — and null there means "Stripe gave us no product to adopt". */
  product: string | null;
};

export type CatalogueClient = {
  products: {
    create(params: { name: string; metadata: Record<string, string> }): Promise<CatalogueProduct>;
    retrieve(id: string): Promise<CatalogueProduct>;
    update(id: string, params: { name?: string; active?: boolean; metadata?: Record<string, string> }): Promise<CatalogueProduct>;
  };
  prices: {
    list(params: { product: string; active: boolean; limit: number }): Promise<{ data: CataloguePrice[] }>;
    retrieve(id: string): Promise<CataloguePrice>;
    create(params: { product: string; unit_amount: number; currency: string; recurring: { interval: string }; metadata: Record<string, string> }): Promise<CataloguePrice>;
    update(id: string, params: { active: boolean }): Promise<CataloguePrice>;
  };
};

/**
 * The real client, narrowed to the port.
 *
 * The cast is the whole reason the port exists: `Stripe.Response<Product>` is a
 * `Product` plus a `lastResponse`, and the parameter types carry every optional
 * field Stripe has. Declaring the four calls this module makes, and asserting
 * once here that the SDK provides them, is what lets the tests be honest.
 */
export const catalogueClient = (): CatalogueClient => getStripe() as unknown as CatalogueClient;

// ── The metadata that links the two catalogues ──────────────────────────────

/** On the Product, so somebody looking at the Stripe Dashboard can find the row
 *  that owns it. Harbour reads the id from its own column, never from this — the
 *  key is for a human, and for the day somebody has to reconcile by hand. */
export const TIER_SLUG_METADATA_KEY = "harbour_tier_slug";

// ── What a sync is asked about, and what it did ─────────────────────────────

/** One tier, reduced to what the catalogue needs. The `stripe*Id` pair is what
 *  Harbour believes today; the sync's job is to make it true. */
export type CatalogueTier = {
  slug: string;
  name: string;
  /** Pence per billing period. */
  pricePennies: number;
  /** `membership_tiers.currency`, "gbp" throughout. */
  currency: string;
  /** "year", or null for a granted tier — which this module refuses. */
  billingInterval: string | null;
  stripeProductId: string | null;
  stripePriceId: string | null;
};

export type CatalogueSync = {
  productId: string;
  priceId: string;
  productCreated: boolean;
  /** The Product was found by following a Price the tier already named, rather
   *  than created — see step 1. Nothing was written to Stripe; the ROW gains a
   *  `stripe_product_id` it should have had all along. */
  productAdopted: boolean;
  /** The Product's name (or its archived state) was brought back into line. */
  productUpdated: boolean;
  priceCreated: boolean;
  /** The Prices deactivated because this tier has moved off them — the one the
   *  row named, plus any this module made for the tier and the row has since
   *  stopped naming. Empty when nothing was superseded. */
  archivedPriceIds: string[];
};

/**
 * What a tier that must NOT have a catalogue had taken off it.
 *
 * 🛑 "NOT BILLABLE" IS NOT "NOTHING TO DO". A tier edited to £0 stops being
 * billable, and a row still naming a live Price at the OLD amount would render
 * "Free" on /membership while Checkout charged the old price. So a
 * non-billable tier is RETIRED: the Price it named deactivated, both ids
 * cleared, and this is what that came to.
 */
export type CatalogueRetirement = {
  retired: true;
  /** The Price deactivated in Stripe, or null when there was none to deactivate
   *  (already archived, already gone, or the row never had one). */
  archivedPriceId: string | null;
  /** The ids taken off the row. Null where the row held none. */
  clearedPriceId: string | null;
  clearedProductId: string | null;
};

/** The two outcomes a database-backed sync can have, told apart by one field. */
export type CatalogueOutcome = CatalogueSync | CatalogueRetirement;

// ── The sync ────────────────────────────────────────────────────────────────

/**
 * Make Stripe's catalogue match this tier. Idempotent: run it twice and the
 * second run writes nothing.
 *
 * No database and no environment: it takes the tier's facts and a client, so
 * the whole of the decision-making is testable against a fake. The callers below
 * do the reading and the writing.
 *
 * The order is the order the objects depend on each other in:
 *
 *  1. **The Product.** Retrieved by the stored id; failing that, ADOPTED from the
 *     Price the tier already names; created only when neither answers.
 *     🛑 A stored id that Stripe does not recognise is treated as absent, which
 *     is the CUT-OVER path: the catalogue is created in test mode first
 *     (docs/stripe-go-live.md), and a test `prod_…` does not exist under a
 *     live key, so the first live sync creates the live Product.
 *
 *     🛑 ADOPTION (what `stripe:check`'s "names a Price but no Product" fix
 *     promises) stops a tier holding only a `price_…` from getting a SECOND
 *     Product and a duplicate active Price at the same amount, with the
 *     original undeactivatable because it hangs off the other Product.
 *  2. **The Price**, out of the Product's own ACTIVE prices. An exact match on
 *     amount, currency and interval is adopted, so a run that lost its id, or a
 *     price created by an earlier run that failed before it could be stored,
 *     does not leave a duplicate behind.
 *  3. **The Price it replaces**, deactivated. Stripe's own recipe for a price
 *     change: *"you can't change a price's amount in the API. Instead, we
 *     recommend creating a new price for the new amount, switch to the new
 *     price's ID, then update the old price to be inactive."*
 *     (https://docs.stripe.com/products-prices/manage-prices, "Edit a price".)
 *
 *     🛑 DEACTIVATING IT DOES NOT BREAK THE RENEWALS STILL ON IT: *"If you
 *     archive a price, any existing subscriptions that use the price remain
 *     active until they're canceled"* (same page, "Archive a price"); `active`
 *     means *"Whether the price can be used for new purchases"*
 *     (https://docs.stripe.com/api/prices/update#update_price-active). Members
 *     on last year's rate renew at it until `bun run stripe:reprice` moves
 *     them; archiving stops only NEW subscriptions on it.
 */
export async function syncTierCatalogue(tier: CatalogueTier, client: CatalogueClient): Promise<CatalogueSync> {
  if (!tierIsBillable(tier)) {
    // Reachable only by a caller that skipped its own gate. Louder than a silent
    // no-op, because the mistake it catches is creating a Price for Life.
    throw new Error(`${tier.name} is not billable, so it has no Stripe Product or Price.`);
  }
  const interval = tier.billingInterval!;
  const currency = (tier.currency || "gbp").toLowerCase();

  // ── 1. The Product ────────────────────────────────────────────────────────
  let productId = tier.stripeProductId;
  let productCreated = false;
  let productAdopted = false;
  let productUpdated = false;
  let existing: CatalogueProduct | null = null;
  if (productId) {
    existing = await retrieveProduct(client, productId);
    if (!existing) productId = null;
  }
  if (!productId && tier.stripePriceId) {
    // Follow the Price to its Product. Both lookups may come back empty (a price
    // id from the other mode, or a Product deleted in the Dashboard), which falls
    // through to creating one.
    const named = await retrievePrice(client, tier.stripePriceId);
    if (named?.product) {
      existing = await retrieveProduct(client, named.product);
      if (existing) {
        productId = existing.id;
        productAdopted = true;
      }
    }
  }
  if (!productId) {
    const created = await client.products.create({ name: tier.name, metadata: { [TIER_SLUG_METADATA_KEY]: tier.slug } });
    productId = created.id;
    productCreated = true;
  } else if (existing && (existing.name !== tier.name || !existing.active)) {
    // A renamed tier renames its Product, so the line on a member's Stripe
    // invoice and receipt is the name the Society uses. `active: true` is here
    // for the tier that was archived in Harbour and brought back — archiving a
    // tier does not archive anything in Stripe, but a Product somebody archived
    // by hand would otherwise refuse new Prices for ever.
    await client.products.update(productId, { name: tier.name, active: true, metadata: { [TIER_SLUG_METADATA_KEY]: tier.slug } });
    productUpdated = true;
  }

  // ── 2. The Price ──────────────────────────────────────────────────────────
  const active = (await client.prices.list({ product: productId, active: true, limit: 100 })).data;
  const wanted = (p: CataloguePrice) => p.unit_amount === tier.pricePennies && p.currency.toLowerCase() === currency && p.recurring?.interval === interval;
  const match = active.find(wanted);

  let priceId: string;
  let priceCreated = false;
  if (match) {
    priceId = match.id;
  } else {
    const created = await client.prices.create({
      product: productId,
      unit_amount: tier.pricePennies,
      currency,
      recurring: { interval },
      metadata: { [TIER_SLUG_METADATA_KEY]: tier.slug },
    });
    priceId = created.id;
    priceCreated = true;
  }

  // ── 3. The Prices it replaces ─────────────────────────────────────────────
  // Two ways a Price on this Product can be one Harbour has moved off, and
  // neither is "every other active Price": one of those could be a promotional
  // rate somebody set up in the Dashboard, which is not Harbour's to archive.
  //
  //  - **The one the tier itself named.** The ordinary price change, and the
  //    only way to catch a Price Harbour did not create, which carries no
  //    metadata to recognise it by.
  //  - **Any Price this module made for this tier**, by its own
  //    `harbour_tier_slug` metadata. 🛑 THE ROW CANNOT ALWAYS NAME IT: a price
  //    change nulls `stripe_price_id` in the same UPDATE, so a failed sync
  //    retried by pressing Save arrives with nothing to supersede and would
  //    leave the old amount active for ever.
  const archivedPriceIds: string[] = [];
  for (const p of active) {
    if (p.id === priceId) continue;
    const ours = p.metadata?.[TIER_SLUG_METADATA_KEY] === tier.slug;
    if (p.id !== tier.stripePriceId && !ours) continue;
    await client.prices.update(p.id, { active: false });
    archivedPriceIds.push(p.id);
  }

  return { productId, priceId, productCreated, productAdopted, productUpdated, priceCreated, archivedPriceIds };
}

/**
 * Take a tier's Stripe catalogue away, because the tier stopped being billable.
 *
 * 🛑 THE PRICE IS DEACTIVATED AND THEN THE IDS ARE CLEARED: the row must never
 * stop naming a Price still open for new subscriptions. Members already on it
 * go on renewing until somebody cancels them, as after a price change (step 3
 * above): a tier that costs nothing today is not a refund of a year paid for.
 *
 * 🛑 THE PRODUCT IS LEFT ALONE IN STRIPE, only unlinked: another active Price
 * could hang off it (a promotional rate somebody made in the Dashboard), as
 * step 3 above respects. The cost: a tier taken to £0 and later priced again
 * gets a NEW Product, so its history is in two. `bun run stripe:check`
 * reports the state either way.
 */
export async function retireTierCatalogue(tier: CatalogueTier, client: CatalogueClient): Promise<CatalogueRetirement> {
  let archivedPriceId: string | null = null;
  if (tier.stripePriceId) {
    const held = await retrievePrice(client, tier.stripePriceId);
    if (held?.active) {
      await client.prices.update(held.id, { active: false });
      archivedPriceId = held.id;
    }
  }
  return { retired: true, archivedPriceId, clearedPriceId: tier.stripePriceId, clearedProductId: tier.stripeProductId };
}

/** The Product, or null when Stripe has never heard of it. Any other failure —
 *  a bad key, a network minute — is left to throw, because "carry on and create
 *  a second Product" is the wrong answer to a transient error. */
async function retrieveProduct(client: CatalogueClient, id: string): Promise<CatalogueProduct | null> {
  try {
    return await client.products.retrieve(id);
  } catch (err) {
    if (isMissingResource(err)) return null;
    throw err;
  }
}

/** The Price, or null when Stripe has never heard of it — a `price_…` from the
 *  other mode reads exactly like one from this one. Same rule as the Product
 *  above: only "no such price" is an answer, everything else throws. */
async function retrievePrice(client: CatalogueClient, id: string): Promise<CataloguePrice | null> {
  try {
    return await client.prices.retrieve(id);
  } catch (err) {
    if (isMissingResource(err)) return null;
    throw err;
  }
}

/** Stripe's "No such product" / "No such price", by its own code rather than by
 *  matching on the message. `resource_missing` is the documented code and is
 *  what the SDK puts on a `StripeInvalidRequestError`. */
function isMissingResource(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  const status = (err as { statusCode?: unknown } | null)?.statusCode;
  return code === "resource_missing" || status === 404;
}

// ── The database-backed callers ─────────────────────────────────────────────

/** One tier row, as the sync reads it. Exported for the caller that has just
 *  written the row and does not want to read it twice. */
export type SyncableTier = CatalogueTier & { id: string };

const toCatalogueTier = (t: typeof membershipTiers.$inferSelect): SyncableTier => ({
  id: t.id,
  slug: t.slug,
  name: t.name,
  pricePennies: t.pricePennies,
  currency: t.currency,
  billingInterval: t.billingInterval,
  stripeProductId: t.stripeProductId,
  stripePriceId: t.stripePriceId,
});

/**
 * Sync one tier and write the ids back.
 *
 * Returns null when there was nothing to do (Stripe dormant, the row gone, the
 * tier archived). Null is not a failure: on the beta it is the answer every
 * time, and a tier saved with no keys must save as usual.
 *
 * A tier that is not billable answers a `CatalogueRetirement` rather than null
 * (see `retireTierCatalogue`): "granted" and "£0" both mean nobody is billed,
 * so the row must not keep the Stripe objects it was holding.
 *
 * Throws whatever Stripe threw. The caller has already saved the row, which is
 * the house policy for Stripe (`changeMembershipTier`, the archive's member
 * move): the database write is not rolled back by a payment provider having a
 * bad minute, and a failure is reported by name.
 */
export async function syncTierWithStripe(tierId: string, opts: { client?: CatalogueClient; supersedes?: string | null } = {}): Promise<CatalogueOutcome | null> {
  if (!isStripeConfigured()) return null;
  const [row] = await db.select().from(membershipTiers).where(eq(membershipTiers.id, tierId)).limit(1);
  if (!row || row.archivedAt) return null;
  // 🛑 THE PRICE THE ROW USED TO NAME, CARRIED IN BY THE CALLER. `updateTier`
  // nulls `stripe_price_id` in the same UPDATE that changes `price_pennies`, so
  // the superseded Price's id is gone from the row by now, and step 3 of the
  // sync needs it.
  const tier = { ...toCatalogueTier(row), stripePriceId: opts.supersedes ?? row.stripePriceId };
  const client = opts.client ?? catalogueClient();

  if (!tierIsBillable(tier)) {
    const retirement = await retireTierCatalogue(tier, client);
    if (row.stripePriceId !== null || row.stripeProductId !== null) {
      await db.update(membershipTiers).set({ stripeProductId: null, stripePriceId: null }).where(eq(membershipTiers.id, tierId));
    }
    return retirement;
  }

  const result = await syncTierCatalogue(tier, client);
  if (result.productId !== row.stripeProductId || result.priceId !== row.stripePriceId) {
    await db.update(membershipTiers).set({ stripeProductId: result.productId, stripePriceId: result.priceId }).where(eq(membershipTiers.id, tierId));
  }
  return result;
}

/** What one tier's turn in a bulk run came to — the shape `bun run stripe:setup`
 *  prints a line from. A tier that threw is reported, not raised: one bad tier
 *  must not stop the other three being put right. */
export type BulkSyncEntry = { slug: string; name: string; result: CatalogueOutcome | null; error: string | null };

/**
 * Sync every billable tier. `bun run stripe:setup` step (a), and the answer to
 * "the keys arrived after the tiers were made" — which is exactly the order
 * docs/stripe-go-live.md puts them in.
 *
 * Archived tiers are skipped: they take no new joins, so a Price for one would
 * be an offer nothing can accept. Their existing Price is left alone in Stripe,
 * which is decision 11's rule and is not this script's to change.
 */
export async function syncBillableTiers(opts: { client?: CatalogueClient } = {}): Promise<BulkSyncEntry[]> {
  if (!isStripeConfigured()) return [];
  const rows = await db.select().from(membershipTiers).orderBy(asc(membershipTiers.sortOrder), asc(membershipTiers.name));
  const client = opts.client ?? catalogueClient();
  const out: BulkSyncEntry[] = [];
  for (const row of rows) {
    if (row.archivedAt) continue;
    const tier = toCatalogueTier(row);
    // 🛑 A NON-BILLABLE TIER IS SKIPPED ONLY WHEN IT HOLDS NOTHING. Life never
    // has a Stripe object and must not get one; a tier just taken to £0 holds a
    // live Price at the old amount, open for new subscriptions, so it is retired
    // here too (also covering an edit made while the keys were off).
    if (!tierIsBillable(tier) && tier.stripePriceId === null && tier.stripeProductId === null) continue;
    try {
      const result = await syncTierWithStripe(row.id, { client });
      out.push({ slug: tier.slug, name: tier.name, result, error: null });
    } catch (err) {
      out.push({ slug: tier.slug, name: tier.name, result: null, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return out;
}
