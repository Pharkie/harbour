import { and, asc, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { members, membershipPeriods, membershipTiers, memberships } from "../db/schema/index.js";
import { tierIsBillable, tierIsJoinable, tierSlugFromName, type AdminMembershipTier } from "../lib/membership-tiers.js";
import { UUID_RE } from "../lib/ids.js";
import { recordAudit } from "./audit.js";
import { assertSection, assertSuperadmin, ServiceError, type Actor } from "./authz.js";
import { liveMembership } from "./membership-check.js";
import { renewalTierId } from "./pending-tier-columns.js";
import { nameOf } from "../lib/member-name.js";

/**
 * People → Membership tiers: read the whole tier table, add one, edit one,
 * reorder them. docs/membership-tiers.md build step 3.
 *
 * 🛑 Superadmin writes, asserted here and not only in the UI. `settings:write`
 * is superadmin-only, but a capability matrix can be widened, and adding a tier
 * or moving a price must not follow it: the same reason role assignment and
 * password-setting sit on `assertSuperadmin` (docs/membership-tiers.md (e),
 * docs/roles.md).
 *
 * READING is `people:read`, matching `/api/membership-tiers`: a tier's name and
 * price are on the public /membership page, and anyone who can open the People
 * register can already see which tier every member is on.
 *
 * Archiving is `services/tier-archive.ts`. `archived_at` is read here (an
 * archived tier renders read-only behind "Show archived") and nothing here
 * sets it.
 */

/** How wrong a price can be typed before it is certainly a mistake. £10,000 a
 *  year is two orders of magnitude above the dearest real tier, so it catches a
 *  pennies-for-pounds slip without ever standing between the office and a price
 *  they meant. */
const MAX_PRICE_PENNIES = 1_000_000;

/** The billing intervals a tier may have. `null` is the granted case (Life):
 *  no recurring billing, no Stripe subscription, never offered on /join.
 *
 *  🛑 ONE BILLABLE INTERVAL IS WHAT KEEPS A PRICE MOVE FREE TODAY. Stripe keeps
 *  a subscription's billing dates only when the new Price has the same period;
 *  a different one is "billed at the new interval, starting on the day of the
 *  change" (docs.stripe.com/billing/subscriptions/change-price), whatever
 *  `proration_behavior` says. A second interval here would make
 *  `repriceSubscriptions` and a tier change bill every subscriber that day. */
const INTERVALS = ["year"] as const;

export type TierInput = {
  name: string;
  slug?: string;
  pricePennies: number;
  billingInterval: string | null;
  // No Stripe ids here: `services/stripe-catalogue.ts` is the only writer of
  // `stripe_price_id` and `stripe_product_id`, because Harbour defines a tier and
  // Stripe is made to match it. The tiers screen shows them; nobody types one.
  blurb?: string | null;
  /** Months free to a first-time member (decision 5). Null = none; zero is
   *  refused, so null is the only way to say it. */
  introductoryFreeMonths?: number | null;
  active?: boolean;
  publicJoinable?: boolean;
  featuredOnMembershipPage?: boolean;
  /** Whether members on this tier are asked at renewal if they are still
   *  training. Off for a new tier — see `createTier`. */
  asksStillTraining?: boolean;
  /** Whether members on this tier may be in Find a therapist at all. On for a
   *  new tier — see `createTier`. */
  directoryListingIncluded?: boolean;
};

const trimOrNull = (v: string | null | undefined): string | null => {
  const s = (v ?? "").trim();
  return s === "" ? null : s;
};

/**
 * The counts the screen cannot get from the tier row: who is on each tier now,
 * and which of those Stripe is still billing on its Price.
 *
 * 🛑 `liveMembership(now)`, the shared predicate, never `status = 'active'`: a
 * member who switched auto-renewal off reads `cancelled` and is still a member
 * until the paid-through date, and a count that dropped them would understate
 * what archiving a tier has to move. It is a list question, so it composes the
 * exported SQL fragment as services/directory.ts does. The two extra clauses
 * are the rest of `hasCurrentMembership`: archived and erased records are not
 * members.
 *
 * `count(distinct member_id)`, because the column is headed MEMBERS: a member
 * with two membership rows on one tier is one person on it.
 *
 * 🛑 And how many of them hold a listing: the number the office needs before
 * unticking "Included in Find a therapist", since that many entries leave the
 * directory on save. Counted from the stored opt-in alone, so it is the same
 * number whichever way the tick-box stands.
 */
async function tierCounts(now: Date): Promise<Map<string, { members: number; subscribers: number; listed: number }>> {
  const rows = await db
    .select({
      tierId: memberships.tierId,
      members: sql<number>`count(distinct ${memberships.memberId})::int`,
      subscribers: sql<number>`count(distinct ${memberships.memberId}) filter (where ${memberships.stripeSubscriptionId} is not null)::int`,
      listed: sql<number>`count(distinct ${memberships.memberId}) filter (where ${members.directoryOptIn})::int`,
    })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    .where(and(liveMembership(now), ne(members.filingState, "archived"), isNull(members.deletedAt)))
    .groupBy(memberships.tierId);
  return new Map(rows.map((r) => [r.tierId, { members: r.members, subscribers: r.subscribers, listed: r.listed }]));
}

/**
 * Which tiers anything at all points at — the test for whether the slug is
 * still editable.
 *
 * A slug is a stable id: it is in `/join?tier=…`, in saved views and in both
 * CSV exports, none of which is a foreign key. So renaming one after anybody has
 * been on the tier leaves a dangling destination nothing would report. Historic
 * runs count as use for the same reason: a `membership_periods` row is what a
 * report about who was a student in 2021 reads.
 */
async function tiersInUse(): Promise<Set<string>> {
  const [held, historic] = await Promise.all([
    db.selectDistinct({ tierId: memberships.tierId }).from(memberships),
    db.selectDistinct({ tierId: membershipPeriods.tierId }).from(membershipPeriods).where(isNotNull(membershipPeriods.tierId)),
  ]);
  return new Set([...held.map((r) => r.tierId), ...historic.map((r) => r.tierId!)]);
}

/** Every tier, in `sort_order`, with its counts. Archived ones included — the
 *  screen hides them behind a toggle rather than the query dropping them, so
 *  "Show archived (1)" can say how many there are. */
export async function listAdminTiers(actor: Actor, opts: { now?: Date } = {}): Promise<AdminMembershipTier[]> {
  assertSection(actor, "people", "read");
  const now = opts.now ?? new Date();
  const [rows, counts, inUse] = await Promise.all([
    db
      .select()
      .from(membershipTiers)
      .orderBy(asc(membershipTiers.sortOrder), asc(membershipTiers.pricePennies), asc(membershipTiers.name)),
    tierCounts(now),
    tiersInUse(),
  ]);
  return rows.map((t) => ({
    id: t.id,
    slug: t.slug,
    name: t.name,
    pricePennies: t.pricePennies,
    currency: t.currency,
    billingInterval: t.billingInterval,
    stripePriceId: t.stripePriceId,
    stripeProductId: t.stripeProductId,
    blurb: t.blurb,
    introductoryFreeMonths: t.introductoryFreeMonths,
    asksStillTraining: t.asksStillTraining,
    active: t.active,
    publicJoinable: t.publicJoinable,
    featuredOnMembershipPage: t.featuredOnMembershipPage,
    directoryListingIncluded: t.directoryListingIncluded,
    sortOrder: t.sortOrder,
    archivedAt: t.archivedAt ? t.archivedAt.toISOString() : null,
    memberCount: counts.get(t.id)?.members ?? 0,
    stripeSubscriberCount: counts.get(t.id)?.subscribers ?? 0,
    listedMemberCount: counts.get(t.id)?.listed ?? 0,
    slugEditable: !inUse.has(t.id),
    joinable: tierIsJoinable(t),
  }));
}

/**
 * The tiers screen's whole state: the rows, and whether Stripe is switched on.
 *
 * 🛑 The dormant flag is a fact about the screen, not a tier, so it is here
 * rather than on every row: with no keys there is one fact, and one line on the
 * page, not an identical error under every billable tier.
 */
export async function tiersScreenState(actor: Actor, opts: { now?: Date } = {}): Promise<{ tiers: AdminMembershipTier[]; stripeDormant: boolean }> {
  const { isStripeConfigured } = await import("./stripe.js");
  return { tiers: await listAdminTiers(actor, opts), stripeDormant: !isStripeConfigured() };
}

/** One tier, re-read after a write, so the caller answers with the row as it
 *  now is rather than with what it sent. */
async function readOne(actor: Actor, id: string): Promise<AdminMembershipTier> {
  const found = (await listAdminTiers(actor)).find((t) => t.id === id);
  if (!found) throw new ServiceError("not_found", "That tier no longer exists.");
  return found;
}

function checkName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new ServiceError("invalid", "Give the tier a name.");
  if (trimmed.length > 80) throw new ServiceError("invalid", "That name is too long — 80 characters at most.");
  return trimmed;
}

function checkPrice(pennies: number): number {
  if (!Number.isFinite(pennies) || pennies < 0) throw new ServiceError("invalid", "A price cannot be negative.");
  const rounded = Math.round(pennies);
  if (rounded > MAX_PRICE_PENNIES) throw new ServiceError("invalid", "That price looks wrong — £10,000 a year is the most a tier can cost.");
  return rounded;
}

/**
 * The free introductory period, validated.
 *
 * Null is "none" and the ONLY way to say it — the column's CHECK forbids zero
 * for the reason PR #409 gives: a column whose null and whose zero mean the same
 * thing is how two reports come to disagree. A blank box on the screen therefore
 * arrives as null rather than as 0.
 *
 * Twenty-four months is the ceiling. It is not a rule anybody asked for; it is
 * the same order of protection `checkPrice` gives, because the field grants
 * membership away and a slip of a keyboard is otherwise indistinguishable from a
 * decision. Two years is well past anything the Society has discussed.
 */
function checkIntroductoryMonths(months: number | null): number | null {
  if (months == null) return null;
  // 🛑 The tiers dialog sends 12 or null from a tick-box, so only the API and a
  // future control can fail this; the column allows other periods on purpose.
  // The message says what the value has to be, not what box to use.
  if (!Number.isInteger(months) || months <= 0) throw new ServiceError("invalid", "A free period is a whole number of months, or none at all.");
  if (months > 24) throw new ServiceError("invalid", "That free period looks wrong — two years is the most a tier can give away.");
  return months;
}

function checkInterval(interval: string | null): string | null {
  if (interval == null) return null;
  if (!(INTERVALS as readonly string[]).includes(interval)) throw new ServiceError("invalid", "A tier is billed per year, or not billed at all.");
  return interval;
}

/** The slug, validated and proven free. Its own function because create and
 *  edit both need it and a second copy is how the two would come to disagree
 *  about what a legal slug is. */
async function checkSlug(slug: string, exceptId: string | null): Promise<string> {
  const clean = tierSlugFromName(slug);
  if (!clean) throw new ServiceError("invalid", "Give the tier a slug — letters and numbers.");
  const [clash] = await db.select({ id: membershipTiers.id }).from(membershipTiers).where(eq(membershipTiers.slug, clean)).limit(1);
  if (clash && clash.id !== exceptId) throw new ServiceError("invalid", `Another tier already uses the slug “${clean}”.`);
  return clean;
}

/**
 * Add a tier.
 *
 * It goes on the END of the order rather than into it: a new tier's place on
 * the public page is an editorial choice, and dropping it beside its price
 * would be the price-ascending sort that decision 6 retired, made once more by
 * the back door.
 *
 * 🛑 It creates the tier's Stripe Product and Price once the keys are set. With
 * Stripe dormant (the beta, and every test) nothing is called and the tier
 * saves creatable, visible and not joinable, which `startJoin` says.
 */
export async function createTier(actor: Actor, input: TierInput): Promise<AdminMembershipTier> {
  assertSuperadmin(actor);
  const name = checkName(input.name);
  const slug = await checkSlug(input.slug?.trim() || name, null);
  const pricePennies = checkPrice(input.pricePennies);
  const [{ max } = { max: null }] = await db.select({ max: sql<number | null>`max(${membershipTiers.sortOrder})` }).from(membershipTiers);

  const [row] = await db
    .insert(membershipTiers)
    .values({
      slug,
      name,
      pricePennies,
      billingInterval: checkInterval(input.billingInterval),
      blurb: trimOrNull(input.blurb),
      introductoryFreeMonths: checkIntroductoryMonths(input.introductoryFreeMonths ?? null),
      // 🛑 OFF unless the office says so, as featuring is: adding a tier and
      // deciding it is a training rate are two acts.
      asksStillTraining: input.asksStillTraining ?? false,
      // 🛑 ON unless the office says otherwise, the other way from the two around
      // it: a Find a therapist listing is what ordinary membership carries, so the
      // tier that withholds one is the exception. Off by default would quietly
      // exclude every new tier from the directory. Same as the column's default.
      directoryListingIncluded: input.directoryListingIncluded ?? true,
      active: input.active ?? true,
      publicJoinable: input.publicJoinable ?? true,
      // 🛑 OFF unless the office says otherwise: adding a tier is not changing the
      // public page, and a new tier has no Stripe Price yet, so a card that appeared
      // on its own would be an offer nobody could take up.
      featuredOnMembershipPage: input.featuredOnMembershipPage ?? false,
      sortOrder: (max ?? 0) + 1,
    })
    .returning({ id: membershipTiers.id });

  await recordAudit({ actor, action: "membership.tier_created", subjectLabel: name, detail: { slug, pricePennies } });
  await syncCatalogue(row!.id, "The tier was added.");
  return readOne(actor, row!.id);
}

/**
 * Put Stripe's catalogue in step with the row just written, and say so if it
 * would not go.
 *
 * 🛑 THE ROW IS ALREADY SAVED WHEN THIS RUNS, and a Stripe failure does not undo
 * it — the same policy `changeMembershipTier` and the archive's member move
 * follow. A payment provider having a bad minute must not lose the office's
 * edit; what a failure buys is a sentence naming what did not happen, so the
 * screen is not left claiming a Price exists.
 *
 * The error is raised rather than logged because the dialog is still open and
 * the person who pressed Save is the person who needs to know. Pressing Save
 * again is the retry — the sync is idempotent, and it runs on every save whether
 * or not any column changed, which is exactly why there is no second "Sync with
 * Stripe" button beside it.
 *
 * Silent on the beta: `syncTierWithStripe` answers null with no keys and for an
 * archived tier. A tier that is not billable has its Price deactivated and its
 * ids cleared (`retireTierCatalogue`).
 *
 * `supersedes` is the Price id the row named BEFORE this save, and it is passed
 * only where the save itself nulled the column — see `updateTier`. Without it a
 * price change would leave the old Price open for new subscriptions, because the
 * sync learns which Price it is replacing by reading the row.
 */
async function syncCatalogue(tierId: string, saved: string, supersedes: string | null = null): Promise<void> {
  const { syncTierWithStripe } = await import("./stripe-catalogue.js");
  try {
    await syncTierWithStripe(tierId, { supersedes });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new StripeSyncError(`${saved} Stripe would not take the change: ${detail}`, detail);
  }
}

/** The save went through and Stripe refused the sync after it: what a key's
 *  fee change answers as a change made (services/agent-wide-changes.ts). */
export class StripeSyncError extends ServiceError {
  constructor(
    message: string,
    readonly stripeMessage: string,
  ) {
    super("invalid", message);
  }
}

export type TierPatch = Partial<TierInput>;

/**
 * Why a tier may not stop billing, or null: the count, and the way out.
 *
 * The way out it names is the one Harbour has. Moving a member to another tier
 * on their record moves their subscription too, so it ends the billing rather
 * than hiding it. The office has no control that cancels a subscription.
 */
export function stopBillingRefusal(tierName: string, subscribers: number): string | null {
  if (subscribers <= 0) return null;
  const who = subscribers === 1 ? "1 member with a subscription" : `${subscribers} members with a subscription`;
  return `${tierName} has ${who}, and Stripe would go on charging them the old price. Move them to another tier first.`;
}

/**
 * Edit a tier.
 *
 * 🛑 CHANGING THE PRICE DOES NOT CHANGE WHAT ANYONE IS PAYING. A changed
 * amount makes a NEW Stripe Price, puts it on the tier and deactivates the old
 * one; Stripe goes on billing every existing subscription on the Price it was
 * created with. `bun run stripe:reprice` (attended) moves them onto the new one
 * from their next renewal (`repriceSubscriptions` below).
 *
 * The slug freezes once anything points at the tier — see `tiersInUse`.
 */
export async function updateTier(actor: Actor, id: string, patch: TierPatch): Promise<AdminMembershipTier> {
  assertSuperadmin(actor);
  await patchTier(actor, id, patch);
  return readOne(actor, id);
}

/** The save itself, once the caller has gated it. */
async function patchTier(actor: Actor, id: string, patch: TierPatch): Promise<void> {
  // A non-uuid id would reach Postgres as a cast error and surface as a 500.
  // The honest answer to "edit the tier at /api/membership-tiers/banana" is 404.
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "That tier no longer exists.");
  const [existing] = await db.select().from(membershipTiers).where(eq(membershipTiers.id, id)).limit(1);
  if (!existing) throw new ServiceError("not_found", "That tier no longer exists.");
  if (existing.archivedAt) throw new ServiceError("invalid", "That tier is archived. Bring it back before editing it.");

  const values: Record<string, unknown> = {};
  if (patch.name !== undefined) values.name = checkName(patch.name);
  if (patch.pricePennies !== undefined) values.pricePennies = checkPrice(patch.pricePennies);
  if (patch.billingInterval !== undefined) values.billingInterval = checkInterval(patch.billingInterval);
  if (patch.blurb !== undefined) values.blurb = trimOrNull(patch.blurb);
  if (patch.introductoryFreeMonths !== undefined) values.introductoryFreeMonths = checkIntroductoryMonths(patch.introductoryFreeMonths);
  if (patch.asksStillTraining !== undefined) values.asksStillTraining = patch.asksStillTraining;
  if (patch.directoryListingIncluded !== undefined) values.directoryListingIncluded = patch.directoryListingIncluded;
  if (patch.active !== undefined) values.active = patch.active;
  if (patch.publicJoinable !== undefined) values.publicJoinable = patch.publicJoinable;
  if (patch.featuredOnMembershipPage !== undefined) values.featuredOnMembershipPage = patch.featuredOnMembershipPage;

  if (patch.slug !== undefined) {
    const wanted = await checkSlug(patch.slug, id);
    if (wanted !== existing.slug) {
      if ((await tiersInUse()).has(id)) {
        throw new ServiceError("invalid", "This tier's slug is fixed — somebody has been on it.");
      }
      values.slug = wanted;
    }
  }

  // 🛑 THE SYNC RUNS EVEN WHEN NOTHING CHANGED, and that is what makes Save the
  // retry. A tier whose Price failed to create last time — Stripe down, the key
  // arriving after the tier was made — has nothing left to edit, so an early
  // return on "no changes" would leave the office pressing a button that could
  // not help them. The sync is idempotent: two calls in a row write nothing the
  // second time.
  if (Object.keys(values).length === 0) {
    await syncCatalogue(id, "Nothing to save on the tier.");
    return;
  }

  // The counts, read at most once however many of the two blocks below need
  // them — one GROUP BY over every live membership is not a query to run twice
  // inside one save.
  let counts: Awaited<ReturnType<typeof tierCounts>> | null = null;
  const countsFor = async (): Promise<{ members: number; subscribers: number; listed: number }> => {
    counts ??= await tierCounts(new Date());
    return counts.get(id) ?? { members: 0, subscribers: 0, listed: 0 };
  };

  // 🛑 A tier cannot stop billing while anybody holds a subscription on it.
  // Typing 0 or switching to "granted" retires the Stripe Price
  // (`retireTierCatalogue`), and Stripe goes on billing every subscription
  // already on a deactivated Price, while `tierNeverExpires` exempts the tier
  // from lapsing and the screen shows it "Free". The refusal gives the count and
  // the way out.
  //
  // 🛑 `in`, not `??`: switching to "granted" sends `billingInterval: null`, and
  // `null ?? existing` reads as no change. `undefined` is "not in this patch";
  // `null` is a value somebody chose, and only `in` tells them apart.
  const after = {
    billingInterval: ("billingInterval" in values ? values.billingInterval : existing.billingInterval) as string | null,
    pricePennies: ("pricePennies" in values ? values.pricePennies : existing.pricePennies) as number,
  };
  if (tierIsBillable(existing) && !tierIsBillable(after)) {
    const refusal = stopBillingRefusal(existing.name, (await countsFor()).subscribers);
    if (refusal) throw new ServiceError("invalid", refusal);
  }

  // 🛑 How many listings this moves, counted BEFORE the write and logged.
  // Switching "Included in Find a therapist" changes the public directory
  // without touching a member row, so the log is the only record of its size;
  // after the update `listedMemberCount` describes the new state.
  const listingFlipped = values.directoryListingIncluded !== undefined && values.directoryListingIncluded !== existing.directoryListingIncluded;
  const listingChange = listingFlipped
    ? {
        directoryListingIncluded: values.directoryListingIncluded as boolean,
        listedMembersAffected: (await countsFor()).listed,
      }
    : {};

  // What the OFFICE changed, captured before the line below adds a column they
  // did not touch. The audit entry answers "what did somebody edit", and
  // `stripe_price_id` is not something anybody can edit.
  const changed = Object.keys(values);
  const priceChanged = values.pricePennies !== undefined && values.pricePennies !== existing.pricePennies;

  // 🛑 A changed price drops the Price id in the SAME update, so the row never
  // quotes one amount while naming a Stripe Price that charges another (a Stripe
  // outage, or dormant keys, would otherwise leave /membership and Checkout
  // disagreeing). With no Price at the new amount, `startJoin` refuses with
  // `payments_not_live` until the sync makes one; Save is the retry. The Price
  // being replaced is passed to the sync by hand, because the column is null.
  if (priceChanged) values.stripePriceId = null;

  await db.update(membershipTiers).set(values).where(eq(membershipTiers.id, id));

  // The old price and the new one, both, because "changed a tier" alone cannot
  // answer the question anyone asks the log: what did this cost before?
  const priceChange = priceChanged ? { fromPricePennies: existing.pricePennies, toPricePennies: values.pricePennies } : {};
  await recordAudit({
    actor,
    action: "membership.tier_updated",
    subjectLabel: (values.name as string | undefined) ?? existing.name,
    detail: { slug: existing.slug, changed, ...priceChange, ...listingChange },
  });
  await syncCatalogue(id, "The tier was saved.", priceChanged ? existing.stripePriceId : null);
}

/**
 * Put the tiers in this order.
 *
 * REPLACE, not "move one up" — the screen sends the whole list as it should
 * read, the same shape services/site-nav.ts uses for the menu. A pair of
 * position swaps would leave two rows sharing a number the moment two requests
 * crossed, and `sort_order` is what the public page reads.
 *
 * Every tier must appear exactly once: a partial list is how a tier ends up
 * with a position nobody chose. Written in one transaction so a half-applied
 * order is not a state the public page can be caught in.
 */
export async function reorderTiers(actor: Actor, ids: string[]): Promise<AdminMembershipTier[]> {
  assertSuperadmin(actor);
  const all = await db.select({ id: membershipTiers.id }).from(membershipTiers);
  const wanted = new Set(ids);
  if (ids.length !== wanted.size) throw new ServiceError("invalid", "That order names a tier twice.");
  if (wanted.size !== all.length || all.some((t) => !wanted.has(t.id))) {
    throw new ServiceError("invalid", "That order is missing a tier. Send every tier, in the order they should read.");
  }

  await db.transaction(async (tx) => {
    for (const [i, id] of ids.entries()) {
      await tx.update(membershipTiers).set({ sortOrder: i + 1 }).where(eq(membershipTiers.id, id));
    }
  });

  const after = await listAdminTiers(actor);
  await recordAudit({
    actor,
    action: "membership.tiers_reordered",
    subjectLabel: after.map((t) => t.name).join(", "),
    detail: { order: after.map((t) => t.slug) },
  });
  return after;
}

// ── Repricing at next renewal: `bun run stripe:reprice` ──────────────────────

export type RepriceRow = {
  name: string;
  tierName: string;
  subscriptionId: string;
  fromPriceId: string;
  toPriceId: string;
  outcome: "pending" | "moved" | "failed";
  error?: string;
};

/**
 * Every live subscription Stripe bills on a different Price from its tier's
 * current one: after a price change, or a tier change Stripe refused. With
 * `apply`, each moves onto the tier's Price with no proration, so nothing is
 * billed today and the new rate applies from the member's next renewal.
 *
 * Attended, from scripts/ops/stripe-reprice.ts: two Stripe calls per
 * subscription is minutes for a big tier, too long for a request. `noPrice`
 * counts live subscriptions on a tier with no Stripe Price, which this cannot
 * move.
 */
export async function repriceSubscriptions(opts: { apply: boolean; now?: Date }): Promise<{ rows: RepriceRow[]; noPrice: number }> {
  const { isStripeConfigured, subscriptionPriceId, updateSubscriptionTier } = await import("./stripe.js");
  if (!isStripeConfigured()) throw new Error("Stripe is not configured: no STRIPE_SECRET_KEY.");
  const subs = await db
    .select({
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
      email: members.email,
      subscriptionId: memberships.stripeSubscriptionId,
      tierName: membershipTiers.name,
      priceId: membershipTiers.stripePriceId,
    })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    // 🛑 The tier the renewal bills: a staff move waiting for it has already
    // put the subscription on the new tier's Price (pending-tier-move.ts).
    .innerJoin(membershipTiers, eq(membershipTiers.id, renewalTierId))
    .where(and(isNotNull(memberships.stripeSubscriptionId), liveMembership(opts.now ?? new Date())))
    .orderBy(asc(membershipTiers.sortOrder), asc(members.lastName));

  const rows: RepriceRow[] = [];
  let noPrice = 0;
  for (const s of subs) {
    if (!s.priceId) {
      noPrice += 1;
      continue;
    }
    const subscriptionId = s.subscriptionId!;
    // Null: Stripe could not say (a deleted subscription, a bad minute). Not a mismatch.
    const current = await subscriptionPriceId(subscriptionId);
    if (current == null || current === s.priceId) continue;
    const row: RepriceRow = {
      name: nameOf(s) || s.email,
      tierName: s.tierName,
      subscriptionId,
      fromPriceId: current,
      toPriceId: s.priceId,
      outcome: "pending",
    };
    if (opts.apply) {
      try {
        await updateSubscriptionTier(subscriptionId, s.priceId);
        row.outcome = "moved";
      } catch (err) {
        row.outcome = "failed";
        row.error = err instanceof Error ? err.message : String(err);
      }
    }
    rows.push(row);
  }

  if (opts.apply && rows.length > 0) {
    await recordAudit({
      actor: { role: "superadmin" },
      action: "membership.tier_price_moved",
      subjectLabel: "stripe:reprice",
      detail: {
        moved: rows.filter((r) => r.outcome === "moved").map((r) => r.subscriptionId),
        failed: rows.filter((r) => r.outcome === "failed").map((r) => r.subscriptionId),
      },
    });
  }
  return { rows, noPrice };
}
