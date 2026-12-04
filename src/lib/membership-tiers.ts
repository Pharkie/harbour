// `tierPrice` renders "Free" at zero rather than "£0" (decision 10). Imported
// rather than repeated: the rule has exactly one home, and lib/format.ts is
// pure, so this module stays client-safe for the admin island.
import { tierPrice, tierRate } from "./format.js";
import { slugFromName } from "./slug.js";

/**
 * What a membership tier costs, and what follows from costing nothing.
 *
 * 🛑 A NON-BILLING TIER NEVER EXPIRES, and that is derived, not stored.
 *
 * Honorary and life memberships are granted, not sold: their tier bills nothing
 * (`price_pennies = 0`, no billing interval), so there is no renewal to miss and
 * nothing for a date to run out on. The automatic jobs — lapse and auto-archive
 * — must leave them alone, and this is the rule they read.
 *
 * No stored flag copies it: a flag set from something drifts from it as soon
 * as one path forgets to write it, so read that something.
 */
export const tierNeverExpires = (pricePennies: number | null | undefined): boolean => (pricePennies ?? 0) <= 0;

/**
 * Does this tier need a Stripe Product and Price?
 *
 * 🛑 THE ONE DEFINITION, because it decides what Harbour CREATES in somebody
 * else's Stripe account (services/stripe-catalogue.ts), not only what a screen
 * says. Two columns, and each one is a different way of saying "nobody is
 * ever billed for this":
 *
 *  - `billing_interval is null` — the granted case. Life is awarded, never sold,
 *    and must never acquire a Price; a subscription on it would be a mandate for
 *    a membership the Society gave away.
 *  - a price of zero — `tierNeverExpires` above. A tier that bills nothing is
 *    permanently exempt from lapsing and from the 24-month auto-archive, so it
 *    is granted in everything but name and takes no subscription either. This is
 *    NOT how the free first year is expressed (that is
 *    `introductory_free_months`, and the tier keeps its real price), so a
 *    billable tier with an introductory offer is still billable here — its
 *    members reach the Price in year two.
 */
export const tierIsBillable = (t: { billingInterval: string | null; pricePennies: number }): boolean =>
  t.billingInterval !== null && !tierNeverExpires(t.pricePennies);

/* ── The tier vocabulary ────────────────────────────────────────────────────
 *
 * 🛑 THERE IS NO TIER CODE. Everything keys on the tier's own SLUG and is
 * labelled with its own NAME, both read from `membership_tiers` and carried to
 * the admin island in this shape — see docs/membership-tiers.md decision 7,
 * build step 1. Adding a tier is a row, and nothing in the code has to hear
 * about it. A fixed code per tier leaves a fifth tier with a "—" badge and no
 * place in reports, facets or exports; a literal price is wrong the moment
 * anyone edits one on the tiers screen.
 */

/** One tier, as every screen that offers or labels tiers reads it. Loaded by
 *  `listTierOptions()` in services/membership.ts and served to the admin island
 *  from `/api/members` and `/api/membership-tiers` — never hand-copied. */
export type MembershipTierOption = {
  slug: string;
  /** What the tier is called. The ONE label: badge, facet, picker, CSV, report. */
  name: string;
  pricePennies: number;
  /** Position in the canonical order (0-based), so a list can be ordered without
   *  re-deriving the rule. That order is `membership_tiers.sort_order`, which
   *  the tiers admin screen's ↑/↓ arrows write; price then name break a tie, so
   *  rows nobody has reordered are in price order. */
  sort: number;
  /** Someone can actually join this online — `tierIsJoinable` below. */
  joinable: boolean;
  /** How many CURRENT members hold this tier — a live membership, not archived,
   *  not erased. Counted in `listTierOptions()` from the shared membership
   *  predicate, so it means the same "member" the rest of Harbour does. It is
   *  what makes "the commonest tier" a fact the register answers rather than a
   *  slug typed into a form. */
  liveMembers: number;
};

/** What `tierIsJoinable` needs to know. Four columns, and each one can say no. */
export type TierJoinability = {
  active: boolean;
  billingInterval: string | null;
  /** `membership_tiers.public_joinable` — see below. */
  publicJoinable: boolean;
  /** `membership_tiers.archived_at`; a retired tier takes no new joins. */
  archivedAt: Date | string | null;
};

/**
 * Can somebody join this tier online? The one definition — `listJoinableTiers`
 * filters on this rather than repeating the rule in SQL, and the admin's "this
 * tier cannot be joined yet" reads the same answer.
 *
 * 🛑 `active` AND `public_joinable` ARE TWO DIFFERENT FACTS: "Switched on" and
 * "On sale to the public". Apart, the Society can have a concessionary rate
 * the office grants and nobody can buy (decision 6).
 *
 * A granted tier (Life) has no billing interval: it is set by staff on the
 * record and never offered on /membership or /join. An archived tier is
 * retired (decision 1) and takes no new joins, which is the part `active`
 * does not say.
 */
export const tierIsJoinable = (t: TierJoinability): boolean => t.active && t.publicJoinable && t.archivedAt == null && t.billingInterval != null;

/** What `tierIsOnMembershipPage` needs: joinability, plus the office's choice. */
export type TierFeaturing = TierJoinability & { featuredOnMembershipPage: boolean };

/**
 * Does this tier get a card on the public Membership page?
 *
 * 🛑 FEATURED **AND** JOINABLE, so archiving a tier takes its card away: the
 * page draws from this and this reads `archived_at`. Nobody has to remember to
 * untick anything, and the tier keeps its setting for the day it is brought
 * back.
 *
 * Two facts rather than one, for the same reason `public_joinable` is apart
 * from `active` (decision 6): a tier can be buyable at a link the office
 * hands out without being one of the rates the page leads on. Featuring is an
 * editorial choice about a page; joinable is whether it may be sold at all.
 */
export const tierIsOnMembershipPage = (t: TierFeaturing): boolean => t.featuredOnMembershipPage && tierIsJoinable(t);

/**
 * Why a FEATURED tier is not on the Membership page — or null when it is.
 *
 * One bare fact, for the tiers screen to state beside the row. It exists
 * because "featured" is a tick the office sets and "joinable" is four other
 * columns, so a ticked tier that draws no card is otherwise silent: the office
 * ticks the box, looks at the page, and finds nothing there.
 *
 * Never a reason for an UNFEATURED tier — that one is absent because somebody
 * chose it, and a screen that explains a setting back to the person who set it
 * is the copy rule's standing complaint (docs/copy-style.md).
 */
export const membershipPageAbsence = (t: TierFeaturing): string | null => {
  if (!t.featuredOnMembershipPage || tierIsOnMembershipPage(t)) return null;
  if (t.archivedAt != null) return "Not on the Membership page — archived.";
  if (t.billingInterval == null) return "Not on the Membership page — granted, not sold.";
  if (!t.active) return "Not on the Membership page — switched off.";
  return "Not on the Membership page — not on sale to the public.";
};

/**
 * A tier anyone may join that costs nothing — the row says "Public" and every
 * join on it is refused. Null for every other tier.
 *
 * 🛑 THE ONE STATE THIS SCREEN CANNOT OTHERWISE ACCOUNT FOR. Decision 10 tells
 * the office to type 0 to make a tier free, and 0 is a legal price beside a
 * yearly interval — so `tierIsJoinable` says yes, the Joinable column reads
 * "Public", and every join is refused because a tier that bills nothing takes
 * no subscription (`tierIsBillable`, and `startJoin`).
 *
 * 🛑 JOINABLE, NOT FEATURED. Asking `tierIsOnMembershipPage` would leave a £0
 * tier the office has not featured silent while its row reads "Public".
 * Featuring is a choice about a PAGE; the refusal is about the TIER, and it
 * happens at `/join?tier=…` whether or not a card is drawn. The granted tier
 * is excluded by `tierIsJoinable` itself — Life has no billing interval, reads
 * "Office", and is meant to cost nothing.
 *
 * A bare fact and a cause, and no advice about what to do instead — the office
 * may well have meant it, and "free first year" is a tick-box three controls
 * further down (docs/copy-style.md).
 */
export const freeTierFact = (t: TierJoinability & { pricePennies: number }): string | null =>
  tierIsJoinable(t) && !tierIsBillable(t) ? "Nobody can join this tier — it costs nothing." : null;

/**
 * How many people are on the tier, and how many of them Stripe is billing.
 *
 * 🛑 ONE FACT KEYED ON THE COUNT. The two numbers are one fact about one tier
 * and belong in one sentence, which is true in every environment and needs no
 * branch on the environment to say it. Two sentences each behind its own
 * condition (Stripe dormant, somebody subscribed) say nothing in one
 * environment and both at once in another.
 *
 * Null at zero members: "0 members are on this tier" is a sentence about
 * nothing, and a brand-new tier does not need telling that nobody has joined it.
 */
export const tierMembersFact = (memberCount: number, subscribers: number): string | null => {
  if (memberCount <= 0) return null;
  const who = memberCount === 1 ? "1 member is" : `${memberCount} members are`;
  // "yet" only where there are none: it is the honest word while payments are
  // dormant and still true afterwards, but "0 have a subscription" beside a
  // number that will never move would be reading the future.
  const subs = subscribers === 0 ? "none has a subscription yet" : subscribers === 1 ? "1 has a subscription" : `${subscribers} have a subscription`;
  return `${who} on this tier; ${subs}.`;
};

/**
 * What "Included in Find a therapist" means for the people already on the tier,
 * given how the box currently stands. Null at zero.
 *
 * 🛑 IT HAS TO READ THE BOX, NOT JUST THE COUNT. "32 members on this tier have
 * their listing switched on." under an UNTICKED box is a true sentence about
 * the members that reads as the opposite of what the screen is doing, because
 * the reader takes it as a statement about the directory. The two facts are
 * different and the office needs both: how many people have asked to be
 * listed, and whether any of them is.
 *
 * Counts and consequences only — no warning, no advice, and absent at zero
 * rather than "0 members", which is a sentence about nothing.
 */
export const directoryListingFact = (listedMemberCount: number, included: boolean): string | null => {
  if (listedMemberCount <= 0) return null;
  const many = listedMemberCount !== 1;
  if (included) {
    return many ? `${listedMemberCount} members on this tier are shown in Find a therapist.` : "1 member on this tier is shown in Find a therapist.";
  }
  return many
    ? `${listedMemberCount} members on this tier have a listing switched on — none is shown while this is off.`
    : "1 member on this tier has a listing switched on — it is not shown while this is off.";
};

/* ── A free first year ──────────────────────────────────────────────────────
 *
 * 🛑 £0 IS NOT AVAILABLE AS "THIS YEAR IS FREE". `tierNeverExpires` at the top
 * of this file makes a tier priced at zero permanently exempt from lapsing and
 * from the 24-month auto-archive — correct for a granted life membership, and
 * catastrophic for a student offer. So the tier keeps its real price and the
 * free period is its own field, `introductory_free_months` (decision 4, build
 * step 8). These are the three things that follow from it, shared because the
 * public page, the join page, the account card and the admin dialog all have to
 * agree about what the offer says.
 */

/**
 * What the tiers screen's "Free first year" tick-box writes.
 *
 * 🛑 THE OFFICE GETS A TICK-BOX; THE COLUMN STAYS MONTHS. The two are not in
 * conflict, and keeping them apart is what makes the offer editable without a
 * migration: `introductory_free_months` carries a CHECK forbidding zero, so
 * null is the only way to say "none", and every render site downstream —
 * `introductoryOfferLine`, `introductoryPeriodLabel`, `introductoryEnd` — is
 * written in months. A boolean column would have to be read alongside a period
 * anyway the first time the Society wants three months rather than twelve.
 *
 * The tick-box does not FLATTEN a tier that carries some other number: ticked
 * keeps whatever the tier already has, and only a tier with none gets twelve.
 * Untick writes null, which is the only "off" the column has.
 */
export const FREE_FIRST_YEAR_MONTHS = 12;

/** Months as the offer names them. Twelve is the case the Society actually has
 *  and "12 months" reads worse than "year"; the rest are counted plainly rather
 *  than spelled, because a tier could carry any number and a word list would run
 *  out. */
export const introductoryPeriodLabel = (months: number): string =>
  months === 12 ? "year" : months === 1 ? "month" : `${months} months`;

/**
 * What a tier with a free period offers a first-time member, in one line.
 *
 * "Free for your first year, then £35 a year" — decision 4, and the reason the
 * second half is not optional: a member who reads only "free" has not been
 * told what next year costs, which is the whole failure the card-less model
 * has to guard against (there is no card, so nothing renews on its own and a
 * member who misses it lapses in silence).
 *
 * Null when the tier grants nothing, so a caller can render the plain price
 * without asking twice.
 */
export const introductoryOfferLine = (input: { pricePennies: number; billingInterval: string | null; introductoryFreeMonths: number | null }): string | null => {
  if (input.introductoryFreeMonths == null || input.introductoryFreeMonths <= 0) return null;
  return `Free for your first ${introductoryPeriodLabel(input.introductoryFreeMonths)}, then ${tierRate(input.pricePennies, input.billingInterval)}`;
};

/**
 * The second half of the offer on its own: "Then £35 a year".
 *
 * For a page whose headline number is already the free one. /join leads with
 * "Free · for your first year", so the full sentence underneath it would say
 * "free" and "first year" a second time each — which is the half of the words
 * Krug means (docs/copy-style.md). /membership leads with £35 and needs the
 * whole offer, so both exist and each page uses the one that adds something.
 */
export const introductoryFollowOnLine = (input: { pricePennies: number; billingInterval: string | null; introductoryFreeMonths: number | null }): string | null => {
  if (input.introductoryFreeMonths == null || input.introductoryFreeMonths <= 0) return null;
  return `Then ${tierRate(input.pricePennies, input.billingInterval)}`;
};

/**
 * The rates in one line, for a page that mentions them in passing.
 *
 * 🛑 READ FROM THE TIERS, never written into a page: a literal rates string
 * drifts the moment anyone edits a price on People → Membership tiers, and
 * can quote a student rate on the same site whose Membership page offers the
 * first year free.
 *
 * Every tier's own NAME, not a short form: a fifth tier has no short form for
 * anybody to invent. The offer is folded in where a tier grants one, because a
 * price with a free year beside it and a price without are different offers
 * and the passing mention is where somebody decides whether to read further.
 */
export const tierRatesLine = (tiers: { name: string; pricePennies: number; introductoryFreeMonths: number | null }[]): string =>
  tiers
    .map((t) => {
      const offer = (t.introductoryFreeMonths ?? 0) > 0 ? ` (first ${introductoryPeriodLabel(t.introductoryFreeMonths!)} free)` : "";
      return `${tierPrice(t.pricePennies)} ${t.name}${offer}`;
    })
    .join(" · ");

/** When a free period that starts at `from` ends.
 *
 *  Calendar months, not 30-day blocks: a member who joins on 3 October is free
 *  until 3 October, which is what "your first year" means to the person reading
 *  it. `setUTCMonth` past the end of a shorter month rolls forward (31 January
 *  + 1 month = 3 March in a non-leap year), so the day is clamped — 31 January
 *  + 12 months is 31 January, and 31 August + 6 months is 28 February rather
 *  than 3 March. Pure, so the date arithmetic is unit-testable without a join. */
export const introductoryEnd = (from: Date, months: number): Date => {
  const end = new Date(from.getTime());
  const day = end.getUTCDate();
  end.setUTCDate(1);
  end.setUTCMonth(end.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
  end.setUTCDate(Math.min(day, lastDay));
  return end;
};

/** Whether this membership is inside a granted free period at `now`.
 *
 *  The stamp is the whole test — `introductory_until` is set at join and never
 *  recomputed, so nothing here re-reads the tier. A date in the past means the
 *  free period is over and the member is on the ordinary paid footing. */
export const inIntroductoryPeriod = (introductoryUntil: Date | null | undefined, now: Date): boolean =>
  introductoryUntil != null && introductoryUntil.getTime() > now.getTime();

/**
 * A tier's slug, generated from its name.
 *
 * 🛑 ONE SLUG RULE FOR THE WHOLE ADMIN (`slugFromName`, `lib/slug.ts`), so
 * *Student's tier* closes its apostrophe up as a new page's title does. The
 * 60-character cap is the only tier-specific part, and it is this line.
 *
 * 🛑 CLIENT-SAFE AND SHARED ON PURPOSE. The add-a-tier form fills the slug box
 * as you type the name, and `createTier` re-derives it from whatever arrives —
 * two implementations of this would mean the box could show one slug and the
 * database store another, which is the kind of drift `/join?tier=…` and every
 * saved view would then be built on. The wrapper is what keeps the CAP from
 * drifting the same way: the form and the service ask for it by name rather
 * than each remembering the number.
 */
export const tierSlugFromName = (name: string): string => slugFromName(name, TIER_SLUG_MAX);

/** 🛑 NOT A COLUMN LIMIT — `membership_tiers.slug` is `text`. It is a cap on
 *  something a person reads and types: a tier's slug is the whole of
 *  `/join?tier=…` and the name every saved view is filed under. */
const TIER_SLUG_MAX = 60;

/**
 * One tier as the MANAGEMENT screen reads it — every column, plus the two
 * counts only a query can answer. `MembershipTierOption` above is the
 * vocabulary every other screen speaks; this is the whole row, and only
 * People → Membership tiers asks for it.
 *
 * Here rather than in `admin/data.ts` because the admin island cannot import
 * `services/**` (CLAUDE.md), so a shape both sides need lives in `lib/` or it
 * gets hand-copied and drifts.
 */
export type AdminMembershipTier = {
  id: string;
  slug: string;
  name: string;
  pricePennies: number;
  currency: string;
  billingInterval: string | null;
  /** 🛑 A FACT, NOT A FIELD. Harbour creates the Price and replaces it when the
   *  amount changes; the screen states the id and nobody types one. Null while
   *  Stripe is dormant, and for a granted tier for ever. */
  stripePriceId: string | null;
  /** The Stripe Product the Price hangs off — stated beside it for the same
   *  reason: it is what somebody searches the Stripe Dashboard for. */
  stripeProductId: string | null;
  blurb: string | null;
  /** Months free to a FIRST-TIME member joining on this tier; null = none. The
   *  tier keeps its real price — see `introductoryOfferLine` above and the note
   *  on `tierNeverExpires` for why £0 cannot express this. */
  introductoryFreeMonths: number | null;
  /** Whether this tier asks its members, each renewal, if they are still
   *  training — and, when they say they have finished, which tier they move to.
   *  A column rather than the slug `student`, so a second training-shaped tier
   *  is asked as well (docs/membership-tiers.md, hard-coded list rows 8-10). */
  asksStillTraining: boolean;
  active: boolean;
  publicJoinable: boolean;
  /** Whether the office has chosen this tier as one the Membership page offers.
   *  It still has to be joinable to appear — `membershipPageAbsence` above is
   *  the row's own account of the gap. */
  featuredOnMembershipPage: boolean;
  /** Whether members on this tier may be in Find a therapist at all (a student
   *  may not list themselves until qualified). Off and every entry on the tier
   *  leaves the public directory the moment it is saved — nothing writes
   *  `directory_opt_in`, so switching it back on restores every one of them. The
   *  rule is services/directory-eligibility.ts. */
  directoryListingIncluded: boolean;
  sortOrder: number;
  /** ISO, or null. Set = retired: read-only on the screen, behind "Show archived". */
  archivedAt: string | null;
  /** How many people hold a LIVE membership on this tier right now —
   *  `liveMembership()` in services/membership-check.ts, so a member who has
   *  switched auto-renewal off but paid through to March still counts. */
  memberCount: number;
  /** Of those, how many hold a Stripe subscription. Counted off the membership
   *  rows, NOT off the tier's Price id: a tier that loses its Price — taken to
   *  £0, or a price change Stripe refused — still has every one of them billing,
   *  and the screen must go on saying so. Changing the price does not change
   *  what they pay (Prices are immutable), which is the fact the edit form
   *  states — decision 8. Zero while Stripe is dormant, because nobody has a
   *  subscription at all. */
  stripeSubscriberCount: number;
  /** Of the members on this tier, how many have their Find a therapist switch
   *  ON — the number of entries that leave (or return to) the public directory
   *  when `directoryListingIncluded` is flipped. Counted from the stored opt-in
   *  alone, so it reads the same whichever way the flag currently stands: it is
   *  what would be published if the tier allowed it. */
  listedMemberCount: number;
  /** Whether the slug may still be edited. It freezes the moment anything
   *  points at the tier: a changed slug breaks saved views and
   *  `/join?tier=…`, both of which store the slug and neither of which is a
   *  foreign key. */
  slugEditable: boolean;
  /** The same answer /join gets — `tierIsJoinable` over this row. */
  joinable: boolean;
};

/** What the archive dialog reads before offering Archive: why it is refused
 *  (the tier still has members, say), or null. services/tier-archive.ts. */
export type TierArchivePlan = { blocked: string | null };

/**
 * What the tiers screen says about the tier's Stripe objects.
 *
 * 🛑 A FACT, NOT A FIELD. Harbour creates the Product and the Price
 * (services/stripe-catalogue.ts), so Harbour is the definition and the ids are
 * something the office READS. A pasted Price id would make the Dashboard the
 * definition, free to disagree with Harbour and nothing to report it.
 *
 * One line, and only ever a bare fact: what exists, or what does not yet
 * (docs/copy-style.md — no advice under a control, and nothing here tells
 * anybody to go and do something). The ids themselves are the fact worth
 * stating, because they are what somebody types into the Stripe Dashboard when
 * they have to look one up.
 *
 * Null for a granted tier: Life has no Stripe object and never will, so a line
 * about its absence would be a gap the reader could do nothing with.
 */
export function tierStripeCatalogueFact(
  tier: Pick<AdminMembershipTier, "stripePriceId" | "stripeProductId" | "billingInterval" | "pricePennies"> | null,
  stripeDormant: boolean,
): string | null {
  if (tier && !tierIsBillable(tier)) return null;
  if (tier?.stripePriceId) return tier.stripeProductId ? `${tier.stripePriceId} · ${tier.stripeProductId}` : tier.stripePriceId;
  if (stripeDormant) return "Created in Stripe once a key is set.";
  return tier ? "Not created in Stripe yet." : "Created in Stripe when the tier is saved.";
}

/** The tier with this slug, or null — for a member with no membership, and for a
 *  slug no tier answers to (an archived tier's rows still name it). */
export const tierOptionForSlug = (tiers: readonly MembershipTierOption[], slug: string | null | undefined): MembershipTierOption | null =>
  (slug ? (tiers.find((t) => t.slug === slug) ?? null) : null);

/** The tier's name, or "—" when there is no tier, or a slug no row answers
 *  to. Visibly missing rather than quietly wrong. */
export const tierNameForSlug = (tiers: readonly MembershipTierOption[], slug: string | null | undefined): string =>
  tierOptionForSlug(tiers, slug)?.name ?? "—";

/** Sort position for a tier slug. A slug with no row sorts after every known
 *  tier — and callers put people with NO tier after that again. */
export const tierRankForSlug = (tiers: readonly MembershipTierOption[], slug: string | null | undefined): number =>
  tierOptionForSlug(tiers, slug)?.sort ?? tiers.length;

/**
 * The tier the office adds people to most — what "Add a person" opens on.
 *
 * 🛑 THE DEFAULT IS THE COMMONEST TIER, not a typed slug: this reads the
 * register, and the answer comes out UK membership on its own. The day the
 * Society's commonest tier stops being UK — a concessionary rate that catches
 * on, a student intake that overtakes it — the form follows without an edit,
 * and a tier added during UAT can become the default by being the one people
 * are actually on.
 *
 * It is the commonest JOINABLE tier. Life is the largest granted tier the
 * Society will ever have and must never be a default: it is granted, never
 * sold, and it never expires (`tierNeverExpires`), so defaulting to it would
 * hand somebody free permanent membership by pressing Save.
 *
 * Null when nothing qualifies — an empty register, or every joinable tier at
 * zero. A form that then opens on no tier is the honest render: there is no
 * "commonest" yet, and guessing one is how a new install files its first member
 * under whichever tier happened to be cheapest.
 *
 * Ties go to the earlier tier in canonical order, so the answer is stable rather
 * than depending on the order rows came back in.
 */
export const commonestJoinableTier = (tiers: readonly MembershipTierOption[]): MembershipTierOption | null => {
  let best: MembershipTierOption | null = null;
  for (const t of tiers) {
    if (!t.joinable || t.liveMembers <= 0) continue;
    if (best === null || t.liveMembers > best.liveMembers) best = t;
  }
  return best;
};
