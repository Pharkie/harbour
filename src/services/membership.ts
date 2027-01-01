import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, notExists, notInArray, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { db } from "../db/client.js";
// A join stamps no free-year date: `approveIntroductoryApplication` does, once
// the office approves. This file only reads it (`inIntroductoryPeriod`).
import { inIntroductoryPeriod, tierIsBillable, tierIsJoinable, tierIsOnMembershipPage, type MembershipTierOption } from "../lib/membership-tiers.js";
import { daysUntil, MEMBERSHIP_INTRO_OFFSETS, MEMBERSHIP_MANUAL_OFFSETS } from "../lib/renewal-reminders.js";
import { awaitsCard, isOverdueRenewal, renewedLandingPath, type RenewalScreen } from "../lib/membership-renewal.js";
import { AUTO_RENEWAL_OFF_REFUSED, autoRenewalOffEmailDefault, autoRenewalOffReasonLabel, deriveStatus, isAutoRenewalOffReason, stripeCollects } from "../lib/member-status.js";
import { baseUrl } from "../lib/env.js";
import { cardLabel, fullDate, longDayKey, tierPrice, londonDayKey } from "../lib/format.js";
import { lastDayPaidKey } from "../lib/member-admin.js";
import { authCredentials, pendingJoinNames, memberCommunications, members, membershipPeriods, membershipTierChanges, membershipTiers, memberships } from "../db/schema/index.js";
import { memberSlugBase, memberSlugTaken, uniqueMemberSlug } from "./directory.js";
import { fileAsMember, fileBackAsContact } from "./member-archive.js";
import { currentMembershipFirst, currentMembershipId, isAbandonedJoin, liveMembership } from "./membership-check.js";
import { recordTierChange } from "./membership-tier-history.js";
import { cancelPendingTierMove, closeOpenCheckoutOrRefuse } from "./pending-tier-move.js";
import { NO_PENDING_MOVE, renewalTierId } from "./pending-tier-columns.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { refusedByList, tellStaffMissed } from "./refused-email-notice.js";
import { editableEmailDef } from "../lib/system-email-templates.js";
import {
  claimCardSetupSession,
  closeEarlierMembershipCheckout,
  createBillingPortalSession,
  createCardSetupCheckout,
  createMembershipCheckout,
  isStripeConfigured,
  rememberMembershipCheckout,
  setSubscriptionAutoRenew,
  updateSubscriptionTier,
} from "./stripe.js";
import { nameOf } from "../lib/member-name.js";
import { SOURCE_UNPROVEN_JOIN } from "../lib/email-prefs.js";

// Membership join / subscribe. A new person signs up (account + pending
// membership) and is sent to Stripe Checkout for the recurring subscription; the
// webhook (services/stripe.ts) activates the membership on payment. An already
// signed-in member uses the same path to start/renew. Dormant-friendly: with no
// Stripe key (or no Price id on the tier) the account + pending membership are
// still created and the member lands on their account, payment pending.

export type JoinableTier = {
  slug: string;
  name: string;
  pricePennies: number;
  currency: string;
  /** What the price is per. Carried so the offer line beside it can say "a year"
   *  from the row rather than assuming one. */
  billingInterval: string | null;
  /** Months free to a first-time member on this tier; null = none. Carried to
   *  /join and /membership so the offer is stated where the price is, rather
   *  than discovered at the end of the form. */
  introductoryFreeMonths: number | null;
};

/**
 * Every tier, in the canonical order, read once.
 *
 * 🛑 THE ORDER IS `sort_order`, WHICH THE OFFICE OWNS (the ↑/↓ arrows on People
 * → Membership tiers); price then name break a tie (docs/membership-tiers.md
 * decision 6). Applied HERE so the People facet, the tier pickers and the
 * public /membership and /join pages cannot each invent one.
 */
async function loadTiersOrdered() {
  return db
    .select({
      id: membershipTiers.id,
      slug: membershipTiers.slug,
      name: membershipTiers.name,
      pricePennies: membershipTiers.pricePennies,
      currency: membershipTiers.currency,
      billingInterval: membershipTiers.billingInterval,
      active: membershipTiers.active,
      publicJoinable: membershipTiers.publicJoinable,
      archivedAt: membershipTiers.archivedAt,
      blurb: membershipTiers.blurb,
      stripePriceId: membershipTiers.stripePriceId,
      featuredOnMembershipPage: membershipTiers.featuredOnMembershipPage,
      introductoryFreeMonths: membershipTiers.introductoryFreeMonths,
    })
    .from(membershipTiers)
    .orderBy(asc(membershipTiers.sortOrder), asc(membershipTiers.pricePennies), asc(membershipTiers.name));
}

/**
 * The tier vocabulary the admin speaks: EVERY tier, active or not, in canonical
 * order. The People badge, the People facet, the tier pickers and the CSV
 * exports all label a tier with the `name` on its own row, so a new tier is a
 * row and nothing more (docs/membership-tiers.md build step 1).
 *
 * Inactive tiers are INCLUDED: members still sit on them, and a list that
 * dropped them would show those people a "—" badge and give the facet no way
 * to find them. `joinable` decides where a tier may be OFFERED.
 */
export async function listTierOptions(now: Date = new Date()): Promise<MembershipTierOption[]> {
  const [rows, counts] = await Promise.all([loadTiersOrdered(), liveMembersByTier(now)]);
  return rows.map((r, i) => ({
    slug: r.slug,
    name: r.name,
    pricePennies: r.pricePennies,
    sort: i,
    joinable: tierIsJoinable(r),
    liveMembers: counts.get(r.slug) ?? 0,
  }));
}

/** Every tier's id, slug and name, archived ones included, in canonical
 *  order: what a filter may name a tier by (the MCP tools take any of the
 *  three). */
export async function tierNames(): Promise<{ id: string; slug: string; name: string }[]> {
  return (await loadTiersOrdered()).map((r) => ({ id: r.id, slug: r.slug, name: r.name }));
}

/**
 * How many CURRENT members each tier holds, so "Add a person" opens on the
 * commonest tier rather than a typed-in default.
 *
 * 🛑 THE MEMBERSHIP HALF IS THE SHARED FRAGMENT: `liveMembership(now)` from
 * services/membership-check.ts, the population form of "is a member". A
 * hand-written `status = 'active'` would miss the paid-through rule: somebody
 * who has switched auto-renewal off reads `cancelled` from the day they click
 * and is a member for the rest of the year they paid for.
 *
 * Archived and erased records are excluded: a default drawn from people who
 * have been filed away is a default drawn from history.
 */
async function liveMembersByTier(now: Date): Promise<Map<string, number>> {
  const rows = await db
    .select({ slug: membershipTiers.slug, count: sql<number>`count(*)::int` })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .innerJoin(members, eq(members.id, memberships.memberId))
    .where(and(liveMembership(now), ne(members.filingState, "archived"), isNull(members.deletedAt)))
    .groupBy(membershipTiers.slug);
  return new Map(rows.map((r) => [r.slug, r.count]));
}

/** Active, billable (recurring) tiers — what someone can actually join online.
 *  The rule itself is `tierIsJoinable` in lib/membership-tiers.ts, shared with
 *  `listTierOptions` above so the public join page and the admin's "can this be
 *  joined?" can never answer differently. */
export async function listJoinableTiers(): Promise<JoinableTier[]> {
  const rows = await loadTiersOrdered();
  return rows
    .filter(tierIsJoinable)
    .map((r) => ({
      slug: r.slug,
      name: r.name,
      pricePennies: r.pricePennies,
      currency: r.currency,
      billingInterval: r.billingInterval,
      introductoryFreeMonths: r.introductoryFreeMonths,
    }));
}

/** One card on the public Membership page. `blurb` is the tier's own line and is
 *  null for a tier with nothing of its own to say; `billingInterval` is what the
 *  card prints beside the price, rather than the page assuming a year. */
export type MembershipPageTier = Omit<JoinableTier, "billingInterval"> & { blurb: string | null; billingInterval: string };

/**
 * The tiers the public Membership page offers, in the order the office set.
 *
 * 🛑 THIS IS THE PAGE'S WHOLE LIST; there are no hand-written cards. The rule
 * is `tierIsOnMembershipPage`: featured, and joinable, so an archived tier's
 * card goes the moment it is archived.
 *
 * 🛑 THE STRIPE PRICE IS ONLY A FILTER ONCE KEYS ARE LIVE. Without keys,
 * filtering on a Price id would empty /membership and /join (as it would
 * `listJoinableTiers`), so every card is listed and a Join comes back to the
 * page's payment error (`startJoin` answers `payments_not_live`). With keys
 * live, `startJoin` refuses a tier with no Price the same way, so its card
 * would dead-end on the form; it comes off the page instead.
 *
 * `stripeLive` is a parameter so both halves are testable without keys; it
 * defaults to the real answer.
 */
export async function listMembershipPageTiers(opts: { stripeLive?: boolean } = {}): Promise<MembershipPageTier[]> {
  const stripeLive = opts.stripeLive ?? isStripeConfigured();
  const rows = await loadTiersOrdered();
  return rows
    .filter((r) => tierIsOnMembershipPage(r) && (!stripeLive || r.stripePriceId != null))
    .map((r) => ({
      slug: r.slug,
      name: r.name,
      pricePennies: r.pricePennies,
      currency: r.currency,
      blurb: r.blurb,
      introductoryFreeMonths: r.introductoryFreeMonths,
      // Non-null by the filter above: `tierIsJoinable` is half of
      // `tierIsOnMembershipPage` and it requires a billing interval.
      billingInterval: r.billingInterval!,
    }));
}

/** The tier somebody is trying to join, or null if this is not a tier anybody
 *  may join. The rule is `tierIsJoinable`, applied to the row rather than spelt
 *  out in SQL a second time — so a tier taken off sale (`public_joinable`) or
 *  retired (`archived_at`) refuses a hand-made POST exactly as it disappears
 *  from /join, and the two answers cannot drift apart. */
async function tierBySlug(slug: string) {
  const [t] = await db.select().from(membershipTiers).where(eq(membershipTiers.slug, slug)).limit(1);
  return t && tierIsJoinable(t) ? t : null;
}

/**
 * The tier a member is RENEWING on: their own row's, resolved without the
 * public-joinable test.
 *
 * 🛑 `public_joinable = false` MEANS "NOBODY CAN BUY THIS OFF THE SHELF"
 * (decision 6: the concessionary rate the office grants), a rule about
 * strangers, not about the member already holding it, who must be able to
 * renew on it. Everything else joinability asks still applies: an inactive
 * tier, an archived one, or one with no billing interval cannot be billed for.
 */
async function ownRenewalTier(slug: string) {
  const [t] = await db.select().from(membershipTiers).where(eq(membershipTiers.slug, slug)).limit(1);
  if (!t) return null;
  return t.active && t.archivedAt == null && t.billingInterval != null ? t : null;
}

export type JoinInput = {
  firstName?: string;
  lastName?: string;
  email?: string;
  tierSlug: string;
  marketingOptIn?: boolean;
  /**
   * Which screen the member pressed the button on, so a renewal comes back to it.
   *
   * 🛑 A CLOSED SET, NOT A PATH. It reaches here from a form field, and a path
   * in a form field is an open redirect with extra steps. Anything else lands
   * on /account.
   */
  returnTo?: RenewalScreen;
  /**
   * What the applicant says they are studying, where, and who could confirm it.
   *
   * All three required for a free first year and ignored for every other join:
   * they are what the membership secretary judges before approving.
   */
  course?: string;
  institution?: string;
  registryEmail?: string;
};
export type JoinResult =
  | {
      ok: true;
      memberId: string;
      isNew: boolean;
      rejoin: boolean;
      resume: boolean;
      checkoutUrl: string | null;
      /**
       * The date a granted free period ends, as stamped on
       * `memberships.introductory_until`. 🛑 NULL FOR A FREE-YEAR APPLICATION: the
       * office's approval stamps the date, not the join, so a join never reports a
       * free year it did not write.
       */
      freeUntil: Date | null;
      /** This join was an APPLICATION for a free first year: a pending
       *  membership and a confirmation email, not a membership. */
      applied: boolean;
      /** The `/verify-email/<token>` path just issued, for the caller to show
       *  while SES is dormant. Null on every other branch. */
      verifyPath: string | null;
      landing: string;
    }
  | {
      ok: false;
      /** 🛑 `payment_unavailable` IS NOT `payments_not_live`, and the difference
       *  is where the reader lands. `payments_not_live` means nothing can be
       *  charged for this tier (no keys, or no Stripe Price on it), and a join
       *  goes back to /membership, which says the payment could not be started
       *  and gives the office's address. This one means the keys are live and
       *  Stripe would not open a Checkout Session: an outage, a rate limit, a
       *  Price these keys have never heard of. Nothing was written and nothing
       *  was charged, so the person goes back to the form they filled in, told
       *  to try again. See `startJoin`'s Checkout block. */
      reason: "bad_tier" | "missing_fields" | "email_taken" | "payments_not_live" | "payment_unavailable" | "already_member" | "missing_course" | "bad_registry_email";
    };

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * Start a join: resolve the tier, create the account if needed + a pending
 * membership, then (when Stripe is live and the tier has a Price) a subscription
 * Checkout Session. Account/session cookie handling stays in the route — this
 * returns the member id, whether it's new, and where to send them next.
 */
export async function startJoin(actor: Actor, input: JoinInput, opts: { baseUrl: string }, now: Date = new Date()): Promise<JoinResult> {
  // 🛑 A MEMBER WHO ALREADY HOLDS A LIVE MEMBERSHIP HAS NOTHING TO BUY HERE. A
  // stale tab or a back-button re-POST would buy a SECOND year today, and
  // `activate_membership`'s `cancelMandates` would end the first subscription
  // with the unused months neither refunded nor recorded. A WordPress-imported
  // membership has NO subscription (`manual`, with a renewal date), so the
  // test is a live membership, not a live subscription.
  //
  // The one exception is an OVERDUE member (the year they paid for is over and
  // nothing will collect the next one), who is here to renew: `isOverdueRenewal`,
  // the predicate the account card and welcome step 2b draw "Renew now" from,
  // so the button and the guard cannot disagree.
  const own = actor?.id ? await ownMembership(actor.id, now) : null;
  if (own && !own.overdue) return { ok: false, reason: "already_member" };

  // 🛑 AND A RENEWING MEMBER RENEWS ON THE TIER THEY HOLD, NOT ON THE ONE THE
  // FORM SENT. "Renew now" carries the tier in a hidden field, which could be
  // edited onto a cheaper rate; the row is the fact.
  //
  // Resolved WITHOUT `public_joinable` (see `ownRenewalTier`): that flag is
  // about strangers, not the member already on the tier. The rest of
  // joinability still applies.
  //
  // 🛑 A STAFF MOVE WAITING FOR THE RENEWAL IS THE TIER THEY RENEW ON
  // (`renewalTierSlug`): the Checkout bills it, and the activation that
  // follows applies the move (pending-tier-move.ts).
  const tier = own ? await ownRenewalTier(own.renewalTierSlug) : await tierBySlug(input.tierSlug);
  if (!tier) return { ok: false, reason: "bad_tier" };
  // 🛑 A TIER THAT COSTS NOTHING CANNOT BE JOINED ONLINE. `tierIsJoinable` asks
  // for a billing interval and a 0/"year" tier has one, so without this a tier
  // the office priced at 0 (decision 10) would render as "Free" and open
  // Checkout on an old Price. Ahead of the free-period branch below:
  // `introductory_free_months` is the ONLY way a year is given away, because
  // it keeps the tier's real price and therefore its renewal.
  if (!tierIsBillable(tier)) return { ok: false, reason: "bad_tier" };

  // 🛑 "REFUSE A JOIN THAT OWES MONEY AND CANNOT TAKE IT": no keys, or keys and
  // a tier whose Price was never pasted in (decision 9). The refusal belongs
  // HERE and not only on the page, as bookEvent's payments_not_live guard does:
  // the page can be bypassed with a hand-made POST, and a half-account (member,
  // credential, pending membership, session, and a promise of a payment never
  // attempted) is not recoverable by the person who made it.
  //
  // 🛑 ASKED TWICE, BECAUSE WHETHER THE JOIN OWES ANYTHING DEPENDS ON WHO IS
  // JOINING: a free year is for a first-time member (decision 5), unknown
  // before the joiner is resolved. A tier that can never be free is refused
  // here, ahead of everything (so `missing_fields` never overtakes
  // `payments_not_live`); a tier that MIGHT be free waits for the answer below,
  // having written nothing.
  const cannotBePaidFor = !isStripeConfigured() || !tier.stripePriceId;
  const offersFreePeriod = (tier.introductoryFreeMonths ?? 0) > 0;
  if (!offersFreePeriod && cannotBePaidFor) return { ok: false, reason: "payments_not_live" };

  let memberId: string;
  let isNew: boolean;
  let email: string;
  let rejoin = false;
  let resume = false;
  let retryName: { firstName: string; lastName: string } | undefined;
  /** Somebody already on file who has never been a member and has no password
   *  (`isPasswordlessContact`): the join continues on their record. */
  let contact = false;
  /** They already hold a live membership, so what they are paying for is this
   *  year of it. Decides the landing copy only — see the assignment below. */
  let renewing = false;
  /** Set on the branches that already have a member id, so the free-year test
   *  below can be asked before anything is written. Null on a brand-new email,
   *  which is first-time by definition. */
  let existingMemberId: string | null = null;
  /** Deferred until after the guard: on this branch nothing may be written
   *  until we know the join can complete.
   *
   *  🛑 THE ID IS MINTED HERE RATHER THAN BY THE INSERT: Checkout is asked for
   *  BEFORE the account is written (see the Checkout block below), and the
   *  Session carries `memberId` in its metadata, which is how the webhook finds
   *  the membership to activate. `members.id` defaults to a random UUID, so
   *  supplying one changes nothing about the row. */
  let createNew: null | { id: string; firstName: string; lastName: string } = null;
  /** The Stripe customer the payment bills. Only the signed-in holder's: a
   *  Checkout given a customer shows their saved card and billing address,
   *  so the signed-out branches, where all anybody has proved is that they
   *  can type an address, go by email (`createMembershipCheckout`). */
  let stripeCustomerId: string | null = null;

  if (actor?.id) {
    // Signed-in member starting/renewing — no new account.
    const [m] = await db.select({ email: members.email, customer: members.stripeCustomerId }).from(members).where(eq(members.id, actor.id)).limit(1);
    if (!m) return { ok: false, reason: "missing_fields" };
    memberId = actor.id;
    existingMemberId = actor.id;
    email = m.email;
    stripeCustomerId = m.customer;
    isNew = false;
    // 🛑 A MEMBER WHO ALREADY HOLDS A LIVE MEMBERSHIP IS RENEWING, NOT JOINING,
    // and lands on renewal words, not "Welcome to the <short name>". Asked of the ROW
    // rather than of the button that got here, so a renewal reached any other
    // way says the same thing.
    renewing = own != null;
  } else {
    const firstName = input.firstName?.trim() ?? "";
    const lastName = input.lastName?.trim() ?? "";
    email = (input.email ?? "").trim().toLowerCase();
    if (!firstName || !lastName || !EMAIL_RE.test(email)) return { ok: false, reason: "missing_fields" };

    const [existing] = await db
      .select({ id: members.id, filingState: members.filingState, deletedAt: members.deletedAt })
      .from(members)
      .where(eq(members.email, email))
      .limit(1);

    if (existing) {
      // 🛑 AN ARCHIVED ADDRESS IS A REJOIN, NOT A REFUSAL. Every other existing
      // address gets `email_taken` ("Please sign in to renew"), which they can act
      // on; an archived person cannot sign in (member-archive.ts `canSignIn`), so
      // for them this is the way back.
      //
      // `deletedAt` is excluded: that is the losing side of a merge, whose address
      // belongs to the record it was merged INTO. Reinstating it would resurrect a
      // duplicate.
      if (existing.deletedAt) return { ok: false, reason: "email_taken" };

      if (existing.filingState !== "archived") {
        // 🛑 AN UNFINISHED JOIN GOES BACK TO CHECKOUT, so the form cannot be used
        // to ask whether an address was once a member: the rejoin below writes
        // nothing and reaches Stripe on every attempt, and an abandoned first join
        // (card declined, tab closed) must behave the same. `email_taken` stays for
        // everybody it is TRUE of (a current member, a lapsed one, anybody with a
        // password), whose "please sign in" is advice they can act on.
        //
        // The person stays unchanged. A paid retry stores its proposed name
        // separately until a payment confirms which attempt succeeded.
        //  - no credential: no signed-out join writes one (`createJoiner`), and
        //    the route signs nobody in, on any branch;
        //  - no row is added, so a hundred presses leave one member and one
        //    `pending` membership. The webhook stamps the tier they actually
        //    bought onto that row (services/stripe.ts, `activate_membership`), so a
        //    different tier on the retry needs no write here.
        //
        // 🛑 ONLY A RECORD WITH NO PASSWORD RESUMES. Whoever holds a password can
        // sign in, so "please sign in" is advice they can act on, and a payment
        // must not land on a record that a password, not the address, opens.
        if ((await isAbandonedJoin(existing.id)) && !(await holdsPassword(existing.id))) {
          memberId = existing.id;
          existingMemberId = existing.id;
          isNew = false;
          resume = true;
          retryName = { firstName, lastName };
        } else if (await isPasswordlessContact(existing.id)) {
          // 🛑 A CONTACT JOINS ON THEIR OWN RECORD, never a second person: a
          // guest booker, a mailing-list sign-up, an office-made record. They
          // have no password, so "please sign in" is advice they cannot act on.
          //
          // As on every signed-out branch, NO PASSWORD IS TAKEN: the address
          // alone must not hand anybody the record. A paid join writes
          // no credential or membership here (`activate_membership` makes their first
          // membership row on payment and files them a member), and the welcome
          // email's button sets their password (`accountPathFor`), which proves
          // the address. A free year writes its application below, as for
          // anybody, and the emailed confirmation link proves the address.
          memberId = existing.id;
          existingMemberId = existing.id;
          isNew = false;
          contact = true;
        } else {
          return { ok: false, reason: "email_taken" };
        }
      } else {
        // 🛑 THE REJOIN WRITES NOTHING HERE: no credential, no membership row, no
        // consent, no un-archiving. The only output is a Checkout Session marked as
        // a rejoin (remembered, so a second press can close it). Two reasons:
        //
        // 1. A failure mid-checkout must leave nothing behind: the person is still
        //    archived, consented to nothing, with no half-made membership.
        // 2. NO PASSWORD IS WRITTEN TO THIS RECORD. An archived record holds a
        //    real person's name, address, membership history and possibly their
        //    UKCP submissions. Once the payment reinstates them, the password they
        //    ALREADY have works, and "Forgotten your password?" proves ownership
        //    by email.
        //
        // The form is the same for everybody, so a rejoin looks identical to an
        // ordinary join right up to the payment: this must not become a way to
        // ask the site whether an address was once a member.
        memberId = existing.id;
        // 🛑 DELIBERATELY NOT `existingMemberId`, so a rejoin can never take
        // the free-year branch below. See the guard's second paragraph.
        isNew = false;
        rejoin = true;
      }
    } else {
      // 🛑 THE ACCOUNT IS NOT WRITTEN YET. Whether the join is payable depends on
      // the tier AND on the joiner being first-time, so the details are held and
      // `createJoiner` runs after the guard: a refused join leaves no member, no
      // credential and no membership row.
      createNew = { id: randomUUID(), firstName, lastName };
      memberId = "";
      isNew = true;
    }
  }

  // The marketing box, drawn only signed out (join.astro). A rejoin carries its
  // own (`rejoin` below).
  const joinMarketing = !actor?.id && !rejoin ? (input.marketingOptIn ?? false) : undefined;

  // ── Does this join owe money? ──────────────────────────────────────────────
  //
  // 🛑 THE FREE YEAR IS FOR A FIRST-TIME MEMBER ONLY (decision 5), or a lapsed
  // member rejoining would get one every other year. `isFirstTimeMember` is the
  // test and asks TWO tables (see its docstring).
  //
  // 🛑 A REJOINING ARCHIVED MEMBER NEVER QUALIFIES. The rejoin writes nothing,
  // and the ONLY proof that the person typing the address owns it is the
  // payment that follows; a card-less join has no such proof, so granting one
  // would reinstate somebody's record for whoever typed their email. They fall
  // through to the paid guard below.
  const freeJoin = !rejoin && offersFreePeriod && (existingMemberId == null || (await isFirstTimeMember(existingMemberId)));

  // The guard's second asking (see the top of this function), reached only by
  // a tier that offers a free period: somebody who turns out NOT to be
  // first-time owes the full price and is refused. A member inside a free year
  // holds a live membership, so the refusal at the top already covers them.
  //
  // 🛑 A FREE-YEAR JOIN NEEDS NO PAYMENT PROCESSOR, at cut-over or before it,
  // so it is not refused for want of a Stripe key (docs/membership-tiers.md
  // (d)(ii)).
  if (!freeJoin && cannotBePaidFor) return { ok: false, reason: "payments_not_live" };

  // 🛑 THE APPLICANT SAYS WHAT THEY ARE STUDYING, OR THERE IS NOTHING TO
  // APPROVE: the membership secretary's one press is a judgement about these
  // three answers, so a free-year join without them is refused rather than
  // queued as an application nobody can decide.
  //
  // 🛑 ALL THREE REQUIRED, THE REGISTRY ADDRESS INCLUDED: its job is to make the
  // claim checkable, so it is validated as an address too.
  const application = {
    course: (input.course ?? "").trim(),
    institution: (input.institution ?? "").trim(),
    registryEmail: (input.registryEmail ?? "").trim().toLowerCase(),
    // What the tier offered at this moment, carried onto the row — see
    // `applicationColumns`.
    freeMonths: tier.introductoryFreeMonths ?? null,
  };
  if (freeJoin && (!application.course || !application.institution || !application.registryEmail)) return { ok: false, reason: "missing_course" };
  if (freeJoin && !EMAIL_RE.test(application.registryEmail)) return { ok: false, reason: "bad_registry_email" };

  // ── Stripe Checkout, BEFORE anything durable is written ────────────────────
  //
  // 🛑 A STRIPE REFUSAL MUST LEAVE NOTHING BEHIND. Opened after `createJoiner`,
  // a failure would leave a member row, a credential and a `pending`
  // membership with no Checkout behind them, and the person's email taken, so
  // pressing the button again could not work.
  //
  // 🛑 CHECKOUT FIRST RATHER THAN A TRANSACTION ROLLED BACK, because of the
  // connection pool: a transaction held across a Stripe call holds one of TEN
  // connections (src/db/client.ts) for up to the SDK's 80-second timeout in an
  // outage, and a handful of joins would take the site down. Asking first needs
  // no transaction: on a refusal there is nothing to undo.
  //
  // 🛑 A SESSION NOBODY IS GIVEN CANNOT BE PAID. If `createJoiner` then loses
  // the email race, the Session's URL is returned to nobody, and it expires
  // unused, having taken no money.
  //
  // A FREE year takes no Checkout. `isStripeConfigured() && tier.stripePriceId`
  // is re-read to narrow the type; the guard above already guarantees both for
  // every paid join that reaches here.
  let checkoutUrl: string | null = null;
  /** The Session opened below, remembered for a second press to close. */
  const opened: { sessionId: string | null } = { sessionId: null };
  if (!freeJoin && isStripeConfigured() && tier.stripePriceId) {
    // 🛑 EVERY JOINER COMES BACK TO SIGN-IN, because nobody is signed in
    // before they have paid (api/membership/join.ts issues no session). Only a
    // member who arrived signed in, renewing, returns to their account. A
    // rejoiner is still archived until the payment lands, and sign-in is where
    // their existing password starts working again.
    //
    // 🛑 A RENEWAL COMES BACK TO THE SCREEN IT WAS STARTED FROM: the welcome and
    // renew wizards' card steps have a "Continue" waiting, and two buttons on
    // one screen must not end in two different places.
    const successUrl = rejoin
      ? `${opts.baseUrl}/sign-in?rejoined=1`
      : // A signed-out joiner has no password yet: theirs is set from the
        // welcome email's link (`accountPathFor`).
        contact || isNew || resume
        ? `${opts.baseUrl}/sign-in?joined=emailed`
        : renewing
          ? `${opts.baseUrl}${renewedLandingPath(input.returnTo)}`
          : `${opts.baseUrl}/account?joined=1`;

    // 🛑 ONE STRIPE PAGE OPEN PER PERSON. Two tabs pressed before either is
    // paid would otherwise be two subscriptions, both payable. So a second
    // press closes the page the first opened (`closeEarlierMembershipCheckout`)
    // before opening its own. One paid meanwhile is settled from Stripe's
    // record now, and they land where that payment sends them; Stripe
    // unreachable opens nothing, and they try again. A first-time joiner has
    // nothing open: their account is written below.
    if (!createNew) {
      const earlier = await closeEarlierMembershipCheckout(memberId);
      if (earlier === "unknown") return { ok: false, reason: "payment_unavailable" };
      if (earlier === "paid") return { ok: true, memberId, isNew, rejoin, resume, checkoutUrl: null, freeUntil: null, applied: false, verifyPath: null, landing: successUrl };
    }

    const joinAttemptId = resume ? randomUUID() : undefined;
    const checkout = await createMembershipCheckout({
      joinAttemptId,
      memberId: createNew ? createNew.id : memberId,
      tierId: tier.id,
      stripePriceId: tier.stripePriceId,
      customerEmail: email,
      stripeCustomerId,
      successUrl,
      cancelUrl: `${opts.baseUrl}/membership?cancelled=1`,
      onOpened: (id) => {
        opened.sessionId = id;
      },
      ...(rejoin ? { rejoin: { marketingOptIn: input.marketingOptIn ?? false } } : {}),
      // Any other signed-out join carries the box to the payment: nothing is
      // recorded against an address nobody has proved.
      ...(joinMarketing !== undefined ? { joinMarketing } : {}),
      ...(joinMarketing ? { joinTickedAt: now } : {}),
    });
    // 🛑 EVERY REFUSAL, NOT ONLY THE STRIPE ONE. The others (the tier row
    // vanishing between two reads, a Session with no URL) are races, and each
    // means the same to the person: they cannot pay, so nothing is written.
    if (!checkout.ok) {
      const { recordAudit } = await import("./audit.js");
      await recordAudit({
        actor,
        action: "membership.join_payment_unavailable",
        // Null for a first-time joiner, because there is no member to point at
        // and there must not be. See the verb's note in src/lib/audit-actions.ts.
        subjectId: createNew ? null : memberId,
        subjectLabel: tier.name,
        // The tier slug and Stripe's own reason. No email, no card detail: the
        // entry's job is to make an outage countable, not to file the person.
        detail: { tier: tier.slug, reason: checkout.reason },
      });
      return { ok: false, reason: "payment_unavailable" };
    }
    if (joinAttemptId && retryName) {
      const name = retryName;
      // Record only a proposal, on the still-unpaid row. The checkout link
      // is not returned until its name can be matched at settlement.
      const remembered = await db.transaction(async (tx) => {
        const [pending] = await tx.select({ id: memberships.id }).from(memberships).where(and(
          eq(memberships.memberId, memberId), eq(memberships.status, "pending"),
          eq(memberships.renewalType, "auto"), isNull(memberships.startedAt), isNull(memberships.stripeSubscriptionId),
        )).for("update");
        if (!pending) return false;
        await tx.insert(pendingJoinNames).values({
          attemptId: joinAttemptId, membershipId: pending.id,
          ...name,
        });
        return true;
      });
      if (!remembered) return { ok: false, reason: "payment_unavailable" };
    }
    checkoutUrl = checkout.url;
  }

  if (createNew) {
    memberId = await createJoiner({
      id: createNew.id,
      email,
      firstName: createNew.firstName,
      lastName: createNew.lastName,
      tierId: tier.id,
      application: freeJoin ? application : null,
      // The tick waits on the record too: the Checkout or the confirmation link
      // carrying it may be left for one opened signed in, which carries none.
      waitingTick: joinMarketing === true,
      checkoutSessionId: opened.sessionId,
      now,
    });
    if (!memberId) return { ok: false, reason: "email_taken" };
  } else {
    if (!rejoin && (!contact || freeJoin)) {
      // A signed-in member starting or renewing, somebody resuming an abandoned
      // join, or a contact applying for a free year. Either way the account
      // exists; what may not is the membership row Checkout (or, for a free
      // year, the office's approval) settles.
      await ensureMembershipRow({ memberId, tierId: tier.id, application: freeJoin ? application : null, now });
    }
    // The page just opened, for the next press to close. On every branch with
    // a record, a rejoin's and a contact's included: a pointer to a Stripe
    // page is not a change to the person, and both can be paid twice.
    if (opened.sessionId) await rememberMembershipCheckout(memberId, opened.sessionId);
    if (joinMarketing === false) {
      const { withdrawJoinTick } = await import("./email-prefs.js");
      await withdrawJoinTick(memberId);
    }
  }

  // ── A free first year is APPLIED FOR ──────────────────────────────────────
  //
  // 🛑 IT GIVES NOTHING UNTIL IT IS CHECKED. What was written above is a
  // `pending` membership carrying the application, and `pending` never counts
  // as live (services/membership-check.ts), so the journal paywall, the
  // members-only archive, the members' ticket rate and the public Find a
  // therapist listing are all shut to it.
  //
  // Two steps remain, and neither is this function's: the applicant confirms
  // the address by opening the emailed link, and the membership secretary
  // approves from People. `services/free-year.ts` owns both.
  if (freeJoin) {
    const { issueVerifyLink, notifyStaffIfQueued } = await import("./free-year.js");
    const firstName = createNew?.firstName ?? (await firstNameOf(memberId));
    const { path } = await issueVerifyLink({ memberId, email, firstName, tierName: tier.name, ...(joinMarketing !== undefined ? { joinMarketing } : {}), ...(joinMarketing ? { joinTickedAt: now } : {}) }, { baseUrl: opts.baseUrl }, now);
    // 🛑 An applicant whose address is ALREADY confirmed (a declined applicant
    // re-applying) is in the queue the moment this row is written, with no link
    // left to click, so the office is notified here. A no-op for everybody
    // else. See `notifyStaffIfQueued`.
    await notifyStaffIfQueued(memberId);
    return {
      ok: true,
      memberId,
      isNew,
      rejoin,
      resume,
      checkoutUrl: null,
      // Nothing has been granted, so there is no date to report. See the field.
      freeUntil: null,
      applied: true,
      verifyPath: path,
      // 🛑 NOT A SIGN-IN FORM: what comes next is an email, so the page says so,
      // and opening the link signs them in (it proves they hold the address).
      // Their password is set from the welcome email once the office approves.
      landing: "/join/check-your-email",
    };
  }

  // No Checkout Session, having asked for none: a paid join with no keys or no
  // Price, both refused above by `payments_not_live`, so this is the type's
  // residue rather than a state. Nobody here has paid, and only a member who
  // arrived with a session (renewing) can open `/account?welcome=1`; a
  // first-time join has no session, so it takes the rejoin's landing.
  return {
    ok: true,
    memberId,
    isNew,
    rejoin,
    resume,
    checkoutUrl,
    // 🛑 NOTHING BUT AN APPROVAL GRANTS A FREE YEAR, so no paid branch can
    // report one.
    freeUntil: null,
    applied: false,
    verifyPath: null,
    landing: checkoutUrl ?? (isNew || rejoin || resume || contact ? "/membership?error=payments_not_live" : "/account?welcome=1"),
  };
}

/** The membership a person holds RIGHT NOW, and whether it is theirs to renew. */
export type OwnMembership = {
  /** The row's own tier, never the form's. */
  tierSlug: string;
  /** What a renewal is billed on: a staff move's waiting tier, else `tierSlug`. */
  renewalTierSlug: string;
  tierName: string;
  /** The end of the year they have paid for, or null on a membership with no
   *  end date (a life member, an office-made row that never had one). */
  runsTo: Date | null;
  /**
   * Their year is over and nothing will collect the next one, so the one thing
   * they may still start here is a renewal (`isOverdueRenewal`). Every screen
   * that offers "Renew now" reads the same predicate, which is what keeps the
   * button and `startJoin`'s refusal describing the same people.
   */
  overdue: boolean;
};

/**
 * The live membership a signed-in person holds, or null.
 *
 * 🛑 ONE ANSWER TO "ARE YOU ALREADY A MEMBER", FOR THE GUARD AND FOR THE PAGES:
 * `startJoin` refuses a current member, /join says so instead of quoting a
 * price, and /membership stops offering Join on their tier. `liveMembership`
 * is the shared predicate every gate uses, so a paid-through cancellation
 * counts here as everywhere else.
 *
 * The overdue half is delegated to `ownCardPrompt` rather than recomputed: it
 * owns the `RenewalFacts` shape the account card is drawn from.
 */
export async function ownMembership(memberId: string, now: Date = new Date()): Promise<OwnMembership | null> {
  const [row] = await db
    .select({
      tierSlug: membershipTiers.slug,
      tierName: membershipTiers.name,
      currentPeriodEnd: memberships.currentPeriodEnd,
      renewalTierSlug: sql<string>`(select t.slug from membership_tiers t where t.id = ${renewalTierId})`,
    })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(and(eq(memberships.memberId, memberId), liveMembership(now)))
    .orderBy(currentMembershipFirst(now))
    .limit(1);
  if (!row) return null;
  const ask = await ownCardPrompt(memberId, now);
  return { tierSlug: row.tierSlug, renewalTierSlug: row.renewalTierSlug ?? row.tierSlug, tierName: row.tierName, runsTo: row.currentPeriodEnd, overdue: ask.overdue };
}

/**
 * Somebody on file who has never held a membership and has no password: a
 * guest booker, a mailing-list sign-up, somebody waiting for a place, an
 * office-made record. `startJoin` continues their join on this record.
 *
 * 🛑 BOTH HALVES. Any membership row is history the join form must not reach
 * (a lapsed or migrated member renews signed in, after "Forgot your
 * password?" if they need one), and a password means they can sign in.
 */
async function isPasswordlessContact(memberId: string): Promise<boolean> {
  const [held] = await db.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, memberId)).limit(1);
  if (held) return false;
  return !(await holdsPassword(memberId));
}

/** Can this person sign in with a password? */
async function holdsPassword(memberId: string): Promise<boolean> {
  const [cred] = await db
    .select({ id: authCredentials.id })
    .from(authCredentials)
    .where(and(eq(authCredentials.memberId, memberId), eq(authCredentials.type, "password")))
    .limit(1);
  return cred != null;
}

/** The applicant's first name for the confirmation email, when the join did not
 *  just type it in. One column, read once. */
async function firstNameOf(memberId: string): Promise<string> {
  const [m] = await db.select({ firstName: members.firstName }).from(members).where(eq(members.id, memberId)).limit(1);
  return m?.firstName ?? "";
}

/**
 * Has this person ever actually been a member?
 *
 * 🛑 TWO TABLES. `membership_periods` is the register (one row per RUN), but
 * nothing writes a period when a membership ends: `reconcileMembershipPeriods`
 * opens one for whoever is live on its nightly pass
 * (services/membership-history.ts), so a membership that lapsed or was
 * cancelled without being SEEN live, including every one cancelled before its
 * first renewal, has no period. Asking the periods table alone would let a
 * lapsed member take a free year.
 *
 * So: a period row, OR any membership row that is not `pending`. `pending` is
 * the only exclusion: an abandoned checkout and an unapproved free-year
 * application are both `pending`, and neither is a membership anybody has had.
 *
 * The answer is STAMPED when asked (`memberships.introductory_until`, written
 * on approval) rather than re-derived: within a day of a free year being
 * granted, both halves answer "not first-time" about that very membership.
 */
export async function isFirstTimeMember(memberId: string): Promise<boolean> {
  const [period] = await db.select({ id: membershipPeriods.id }).from(membershipPeriods).where(eq(membershipPeriods.memberId, memberId)).limit(1);
  if (period) return false;
  const [held] = await db
    .select({ id: memberships.id })
    .from(memberships)
    .where(and(eq(memberships.memberId, memberId), ne(memberships.status, "pending")))
    .limit(1);
  return !held;
}

/** The three answers a free-year application carries, already trimmed. Null
 *  everywhere means "this join is not an application" — the one flag that
 *  decides `renewal_type` and whether the secretary's queue ever sees the row. */
type FreeYearApplicationInput = { course: string; institution: string; registryEmail: string; freeMonths: number | null };

/** …as membership columns. One place, because two call sites write them and a
 *  hand-copied pair is how a field comes to be stored on a new joiner and not on
 *  a signed-in one. */
const applicationColumns = (a: FreeYearApplicationInput | null, now: Date) =>
  a == null
    ? {}
    : {
        introductoryAppliedAt: now,
        introductoryCourse: a.course,
        introductoryInstitution: a.institution,
        introductoryRegistryEmail: a.registryEmail,
        // 🛑 THE OFFER AS IT STOOD AT THE APPLICATION. The tick-box is the
        // office's and it moves; what somebody applied for does not, and the
        // member's own card quotes it. Approval does not GRANT from it:
        // `approveFreeYear` re-reads the tier, so a withdrawn offer is a refusal.
        introductoryFreeMonths: a.freeMonths,
      };

/**
 * The membership row a join settles onto, for somebody whose ACCOUNT already
 * exists: a signed-in member renewing, or a resumed abandoned join.
 *
 * Both kinds of join write a `pending` row; a paid join waits for the Stripe
 * webhook, a free-year application for the membership secretary. The
 * application carries `introductory_applied_at`, the applicant's account of
 * their course, and `renewal_type: manual`: there is no subscription and none
 * is coming (docs/membership-tiers.md (d)(ii)). `approveFreeYear`
 * (services/free-year.ts) makes it `active`.
 *
 * An existing `active` or `pending` row is never duplicated. A pending one
 * takes the application in place (it is the row this join is settling); an
 * active one is left alone, and wins where a merge has left both.
 */
async function ensureMembershipRow(args: { memberId: string; tierId: string; application: FreeYearApplicationInput | null; now: Date }): Promise<void> {
  const { memberId, tierId, application, now } = args;
  const applied = applicationColumns(application, now);
  const [current] = await db
    .select({ id: memberships.id, status: memberships.status })
    .from(memberships)
    .where(and(eq(memberships.memberId, memberId), inArray(memberships.status, ["active", "pending"])))
    .orderBy(currentMembershipFirst(now))
    .limit(1);

  if (!current) {
    // A signed-in contact (a booking contact who set a password) joining files
    // as `member` with the row.
    await db.transaction(async (tx) => {
      await tx.insert(memberships).values({ memberId, tierId, status: "pending", renewalType: application == null ? "auto" : "manual", ...applied });
      await fileAsMember(tx, memberId);
    });
    return;
  }
  if (application == null || current.status !== "pending") return;
  // 🛑 THE OLD REFUSAL IS CLEARED: a declined applicant may apply again (the
  // decline email says so), and a leftover stamp would put them straight back
  // into `freeYearStage`'s "declined" with a fresh application underneath it,
  // which the office could not act on. The decision stays in the audit trail.
  await db
    .update(memberships)
    .set({ tierId, renewalType: "manual", introductoryDeclinedAt: null, introductoryDeclinedReason: null, updatedAt: now, ...applied })
    .where(eq(memberships.id, current.id));
}

/**
 * Account + membership as one atomic unit — a failure partway must never leave
 * a member with no membership row. Returns
 * "" when the email unique index fires on a concurrent signup, which the caller
 * reports as taken.
 *
 * `application` set means this is a free-year APPLICATION rather than a join
 * awaiting a Stripe webhook — both are `pending`, and neither is a membership
 * yet. See `ensureMembershipRow`.
 *
 * 🛑 NO CREDENTIAL. Nobody at a signed-out join has proved they hold the
 * address, so the record opens to whoever next proves it: the welcome email's
 * button sets the password (`accountPathFor`), a free year's confirmation link
 * signs them in, and "Forgotten your password?" reaches them meanwhile.
 */
async function createJoiner(args: {
  /** Minted by the caller, because the Stripe Checkout Session that has ALREADY
   *  been opened carries it in its metadata — see the Checkout block in
   *  `startJoin`. The column's own `defaultRandom()` would produce a different
   *  id, and the webhook would then activate nothing. */
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  tierId: string;
  application: FreeYearApplicationInput | null;
  /** They ticked the marketing box: held as not yet a yes
   *  (`SOURCE_UNPROVEN_JOIN`) until a payment or a confirmed address proves it. */
  waitingTick: boolean;
  /** The Checkout Session already opened for this join, remembered for a
   *  second press to close (`closeEarlierMembershipCheckout`). */
  checkoutSessionId: string | null;
  now: Date;
}): Promise<string> {
  const { email, firstName, lastName, application, now } = args;
  // The unique email index turns a concurrent duplicate signup into a clean
  // rollback rather than two half-accounts.
  // A readable directory URL slug from the name, de-duplicated against existing
  // members (jane-smith, jane-smith-2…). Set at creation so a member is
  // directory-listable the moment they opt in — no separate backfill needed.
  const slug = await uniqueMemberSlug(memberSlugBase(firstName, lastName), (s) => memberSlugTaken(s));

  try {
    return await db.transaction(async (tx) => {
      // Marketing consent is explicit opt-in for self-serve joiners (the column
      // defaults true for migrated established members; PECR/GDPR: no
      // pre-ticked consent). The join's box, ticked or empty, is recorded only
      // once paid or confirmed (`setJoinMarketing`): anybody can type an address.
      // A tick is held meanwhile, off (`waitingTick`).
      const [created] = await tx
        .insert(members)
        .values({ id: args.id, email, firstName, lastName, slug, marketingOptIn: false, marketingOptInSource: args.waitingTick ? SOURCE_UNPROVEN_JOIN : null, membershipCheckoutSessionId: args.checkoutSessionId })
        .returning({ id: members.id });
      const id = created!.id;
      await tx.insert(memberships).values({
        memberId: id,
        tierId: args.tierId,
        status: "pending",
        renewalType: application == null ? "auto" : "manual",
        ...applicationColumns(application, now),
      });
      return id;
    });
  } catch {
    // Almost always the email unique index firing on a race; treat as taken.
    return "";
  }
}

// ── Self-service: auto-renewal + payment management ──────────────────────────

/** The member's current membership for self-service billing: active, pending,
 *  or cancelled-but-paid-through (`liveMembership` — the member who switched
 *  auto-renewal off is exactly the one who comes back to switch it on), in
 *  `currentMembershipFirst` order, as `getAccountSummary` reads it, so the row
 *  the buttons act on is the row the account page described. */
export async function ownBillableMembership(memberId: string, now: Date) {
  const [ms] = await db
    .select({
      id: memberships.id,
      status: memberships.status,
      renewalType: memberships.renewalType,
      sub: memberships.stripeSubscriptionId,
      periodEnd: memberships.currentPeriodEnd,
      cancelAt: memberships.cancelAt,
    })
    .from(memberships)
    .where(and(eq(memberships.memberId, memberId), or(liveMembership(now), eq(memberships.status, "pending"))))
    .orderBy(currentMembershipFirst(now))
    .limit(1);
  return ms ?? null;
}

/**
 * Turn the member's own auto-renewal off (cancel at period end) or back on. Off
 * means the membership runs to its current period end, then lapses — no mid-term
 * cancellation. Tells Stripe when there's a live subscription + keys; while
 * Stripe is dormant the row alone reflects the choice (so the review build
 * demonstrates the UX). A live refusal changes nothing (`switchAutoRenewal`).
 *
 * Back on from a paid-through cancellation reinstates the membership itself —
 * `active`, no end date — mirroring the `resume_membership` webhook settlement.
 */
export async function setOwnAutoRenewal(actor: Actor, autoRenew: boolean): Promise<{ ok: boolean; reason?: "no_subscription" | "stripe_refused" }> {
  if (!actor?.id) return { ok: false };
  const now = new Date();
  const ms = await ownBillableMembership(actor.id, now);
  if (!ms) return { ok: false };
  const res = await switchAutoRenewal(actor.id, ms, autoRenew, now);
  return res.reason ? { ok: res.ok, reason: res.reason } : { ok: res.ok };
}

/**
 * 🛑 THE ONE PATH TO STRIPE FOR AUTO-RENEWAL, whoever presses it: the member's
 * own switch on /account (`setOwnAutoRenewal`) and the office's Turn off
 * auto-renewal on the record (`turnOffAutoRenewalForMember`). A second path
 * would be a second idea of what "off" writes, and the record's "Ends" row
 * reads this one.
 *
 * 🛑 A LIVE STRIPE REFUSAL WRITES NOTHING (`stripe_refused`). An end date on
 * the row while Stripe goes on charging makes the record say "Ends" on a
 * membership that renews, so Harbour never claims an end, or a renewal, that
 * Stripe doesn't have.
 */
async function switchAutoRenewal(
  memberId: string,
  ms: NonNullable<Awaited<ReturnType<typeof ownBillableMembership>>>,
  autoRenew: boolean,
  now: Date,
): Promise<{ ok: boolean; reason?: "no_subscription" | "stripe_refused" }> {
  // False only when live Stripe refused. Dormant Stripe has nothing to tell,
  // and a membership with no subscription has nothing to tell it about.
  const stripeAgrees = async (): Promise<boolean> => !ms.sub || !isStripeConfigured() || (await setSubscriptionAutoRenew(ms.sub, autoRenew));
  // 🛑 THERE IS NOTHING TO TURN ON WITHOUT A SUBSCRIPTION: a migrated member
  // (`manual`, no subscription) would get "Auto-renewal is back on." with
  // nothing behind it. The account page offers "Add a card" instead, so what
  // reaches here is a hand-made POST or a stale form, and a refusal is the
  // honest answer.
  //
  // 🛑 THE TEST IS "WOULD THIS WRITE CHANGE ANYTHING", not "is there a
  // subscription". A member who switched renewal off carries a `cancel_at` or
  // a `cancelled` status, and clearing it is a genuine change whether or not
  // Stripe is behind it. Turning it OFF writes a real date, so it is untouched.
  if (autoRenew && !ms.sub && !ms.cancelAt && ms.status !== "cancelled") return { ok: false, reason: "no_subscription" };
  if (autoRenew && ms.status === "cancelled") {
    // 🛑 Guarded flip, database first. A rejoin can leave this paid-through
    // cancelled row beside a newer active one, and flipping this one too would
    // violate `memberships_one_active_per_member`. `currentMembershipFirst`
    // picks the active row of that pair (both live, it started later), so reaching here with a second active
    // row is a race (a webhook activation between the read and this write) —
    // the guard makes the write refuse rather than throw. And Stripe is only
    // told after the flip stands: resuming this row's subscription while
    // another is live would bill the member twice.
    const other = alias(memberships, "other_membership");
    const flipped = await db
      .update(memberships)
      .set({ status: "active", cancelAt: null, updatedAt: now })
      .where(
        and(
          eq(memberships.id, ms.id),
          notExists(db.select({ id: other.id }).from(other).where(and(eq(other.memberId, memberId), eq(other.status, "active"), ne(other.id, ms.id)))),
        ),
      )
      .returning({ id: memberships.id });
    if (!flipped.length) return { ok: false };
    if (!(await stripeAgrees())) {
      // The flip had to come first, so a refusal puts the row back as it was.
      await db.update(memberships).set({ status: "cancelled", cancelAt: ms.cancelAt, updatedAt: now }).where(eq(memberships.id, ms.id));
      return { ok: false, reason: "stripe_refused" };
    }
    return { ok: true };
  }
  if (!(await stripeAgrees())) return { ok: false, reason: "stripe_refused" };
  await db
    .update(memberships)
    .set({ cancelAt: autoRenew ? null : (ms.periodEnd ?? null), updatedAt: now })
    .where(eq(memberships.id, ms.id));
  return { ok: true };
}

export type AutoRenewalOffResult = { ok: true; emailed: boolean } | { ok: false; error: string };

/**
 * The office turns a member's auto-renewal off for them, from the record: a
 * member who rang because they cannot use the website, a bereavement, an
 * office mistake. Membership secretary work, so the gate is Change tier's
 * (`changeMembershipTier`), not the Treasurer's.
 *
 * Offered only while Stripe is collecting (`stripeCollects`), and it goes
 * through `switchAutoRenewal`, the member's own switch: Stripe is told to
 * cancel at period end, and the row gets the end date, so the record reads
 * "Ends" exactly as when the member does it themselves. Turning it back on
 * stays the member's: nothing here restarts a charge.
 *
 * The member is emailed (`membership-autorenewal-off`) when the dialog's Email
 * the member box is ticked (`email`), and only with a date to give them: the
 * record's Paid to, as in the dialog. Left out, `email` takes the reason's
 * default (`autoRenewalOffEmailDefault`: not after a bereavement). Activity
 * records the reason and whether the email went; one that did not, or may not
 * have, is told to the office (`tellStaffMissed`).
 *
 * When live Stripe refuses, nothing changes and nobody is emailed: the dialog
 * shows `AUTO_RENEWAL_OFF_REFUSED` and stays open, and Activity records the
 * attempt (`member.autorenewal_not_turned_off`) with its reason.
 */
export async function turnOffAutoRenewalForMember(actor: Actor, memberId: string, input: { reason?: unknown; email?: unknown }): Promise<AutoRenewalOffResult> {
  assertSection(actor, "people", "write");
  const reason = input?.reason;
  if (!isAutoRenewalOffReason(reason)) throw new ServiceError("invalid", "Choose a reason.");
  const email = typeof input?.email === "boolean" ? input.email : autoRenewalOffEmailDefault(reason);
  const now = new Date();
  const ms = await ownBillableMembership(memberId, now);
  if (!ms || !stripeCollects({ status: ms.status, renewalType: ms.renewalType, stripeSubscriptionId: ms.sub, cancelAt: ms.cancelAt })) {
    throw new ServiceError("invalid", "Nothing is renewing this membership by card.");
  }
  const { recordAudit } = await import("./audit.js");
  const switched = await switchAutoRenewal(memberId, ms, false, now);
  if (!switched.ok) {
    await recordAudit({ actor, action: "member.autorenewal_not_turned_off", subjectId: memberId, detail: { reason: autoRenewalOffReasonLabel(reason) } });
    return { ok: false, error: AUTO_RENEWAL_OFF_REFUSED };
  }

  let emailed = false;
  // The record's Paid to (`lastDayPaidKey`), the day the dialog gave the office.
  const runsTo = ms.periodEnd ? lastDayPaidKey(ms.periodEnd) : null;
  if (email && runsTo) {
    // Best-effort, like every notice: Stripe and the row are already done. It is
    // tried once, and the office is told of one that did not go or may not have.
    // Until the subject is known, a notice names the email as System emails does.
    let subject = editableEmailDef("membership-autorenewal-off")!.name;
    let missed: "refused" | "unconfirmed" | null = null;
    try {
      const [to] = await db
        .select({ email: members.email, first: members.firstName, tier: membershipTiers.name })
        .from(memberships)
        .innerJoin(members, eq(members.id, memberships.memberId))
        .leftJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
        .where(eq(memberships.id, ms.id))
        .limit(1);
      if (to?.email) {
        const { sendSystemEmail } = await import("./system-emails.js");
        const sent = await sendSystemEmail("membership-autorenewal-off", to.email, {
          vars: { first_name: to.first, tier: to.tier ?? "Membership", date: longDayKey(runsTo) },
          ctaUrl: `${baseUrl()}/account`,
        });
        subject = sent.subject;
        emailed = sent.result.ok;
        if (refusedByList(sent.result)) missed = "refused";
        else if (!sent.result.ok && sent.result.reason === "error") missed = "unconfirmed";
        if (emailed) await db.insert(memberCommunications).values({ memberId, channel: "email", kind: "membership-autorenewal-off", subject, body: sent.text, sentBy: "system" });
      }
    } catch (e) {
      console.error("[membership] auto-renewal-off email failed", e);
      // A fault after it went is the record's, not the email's.
      if (!emailed) missed = "unconfirmed";
    }
    if (missed) {
      const headline =
        missed === "refused"
          ? { one: "A renewal email couldn’t be sent", many: "Renewal emails couldn’t be sent" }
          : { one: "A renewal email is not confirmed as sent", many: "Renewal emails are not confirmed as sent" };
      // Once per switch-off: a later one the same year is reported too.
      await tellStaffMissed(missed, headline, [{ memberId, subject, once: `membership-autorenewal-off:${now.toISOString()}` }]);
    }
  }

  const detail = { reason: autoRenewalOffReasonLabel(reason), emailed: emailed ? "yes" : "no" };
  await recordAudit({ actor, action: "member.autorenewal_turned_off", subjectId: memberId, detail });
  return { ok: true, emailed };
}

export type CardPrompt = {
  /** This member has a live membership that nothing can renew. */
  needed: boolean;
  /**
   * The year they paid for is already over, so the ask is a RENEWAL (money
   * today) rather than a card for a future renewal date (`isOverdueRenewal`).
   * Every surface that draws the ask reads this, so the account card and step
   * 2b cannot offer different things to the same person.
   */
  overdue: boolean;
  tierName: string;
  /** The tier to renew ON — the value the renewal POST carries. `startJoin`
   *  takes a slug, and this is the row's own, so a renewal cannot land on a
   *  tier the member is not actually holding. */
  tierSlug: string;
  /** The tier's own price, formatted ("£50"), plus its interval ("year"). */
  price: string;
  interval: string | null;
  /** When the current period ends, formatted ("Tue 1 Dec 2026"), or null. */
  renewsOn: string | null;
};

/**
 * Does this member need to add a card, and the three facts the ask states?
 *
 * 🛑 THE SAME PREDICATE THE ACCOUNT CARD USES — `awaitsCard`, in
 * lib/membership-renewal.ts — so the onboarding step and the dashboard cannot
 * disagree about who is asked. It is a separate query rather than a call to
 * `getAccountSummary` only because the onboarding shell asks it on EVERY step
 * (the rail has to know whether 2b exists before the member reaches it), and
 * the summary runs five queries the wizard has no use for.
 */
export async function ownCardPrompt(memberId: string, now: Date = new Date()): Promise<CardPrompt> {
  const none: CardPrompt = { needed: false, overdue: false, tierName: "", tierSlug: "", price: "", interval: null, renewsOn: null };
  const [ms] = await db
    .select({
      status: memberships.status,
      // Not `renewal_type`: whether a card is needed depends on whether anything
      // will collect, and the column says only how the membership was set up.
      currentPeriodEnd: memberships.currentPeriodEnd,
      cancelAt: memberships.cancelAt,
      sub: memberships.stripeSubscriptionId,
      cardLast4: memberships.cardLast4,
      introductoryUntil: memberships.introductoryUntil,
      tierName: membershipTiers.name,
      tierSlug: membershipTiers.slug,
      pricePennies: membershipTiers.pricePennies,
      billingInterval: membershipTiers.billingInterval,
    })
    .from(memberships)
    // 🛑 The tier the renewal is billed on: a staff move waiting for it is
    // what the card (or "Renew now") will pay for (pending-tier-move.ts).
    .innerJoin(membershipTiers, eq(membershipTiers.id, renewalTierId))
    .where(eq(memberships.memberId, memberId))
    .orderBy(currentMembershipFirst(now))
    .limit(1);
  if (!ms) return none;

  const periodEnd = ms.currentPeriodEnd;
  const inIntroductoryYear =
    ms.introductoryUntil != null && periodEnd != null && periodEnd.getTime() <= ms.introductoryUntil.getTime() && ms.introductoryUntil.getTime() > now.getTime();
  const facts = {
    status: deriveStatus(ms.status, { currentPeriodEnd: ms.currentPeriodEnd, cancelAt: ms.cancelAt }, now),
    // The TIER, not `renewal_type`: a life membership collects nothing and must
    // never be asked for a card; an `auto` membership with no subscription is
    // the WordPress import's shape and must be.
    billable: tierIsBillable(ms),
    inIntroductoryYear,
    hasCard: ms.cardLast4 != null,
    hasSubscription: ms.sub != null,
    cancelAt: ms.cancelAt,
    currentPeriodEnd: ms.currentPeriodEnd,
  };
  if (!awaitsCard(facts)) return none;
  return {
    needed: true,
    overdue: isOverdueRenewal(facts, now),
    tierName: ms.tierName,
    tierSlug: ms.tierSlug,
    price: tierPrice(ms.pricePennies),
    interval: ms.billingInterval,
    renewsOn: periodEnd ? fullDate(periodEnd) : null,
  };
}

/**
 * A Stripe Billing Portal URL for the member to update their card. Needs a Stripe
 * customer and live keys; null without them (the caller then flashes its
 * card-page error).
 *
 * 🛑 NULL ALSO COVERS "STRIPE REFUSED". `createBillingPortalSession` has no
 * catch of its own, and both callers (`/api/account/billing-portal`,
 * `/api/welcome/card`) fall back on null, so a throw would reach a 500 page. A
 * stored `stripe_customer_id` belongs to ONE Stripe mode (a test-mode customer
 * is `resource_missing` to a live key, and the reverse), and a rate limit or
 * network blip does the same for a moment.
 *
 * Logged rather than silent: the member gets the routes' flash, and the reason
 * is in the server log for the office to look up in the Dashboard.
 */
export async function ownBillingPortalUrl(actor: Actor, returnUrl: string): Promise<string | null> {
  if (!actor?.id || !isStripeConfigured()) return null;
  const [m] = await db.select({ customer: members.stripeCustomerId }).from(members).where(eq(members.id, actor.id)).limit(1);
  if (!m?.customer) return null;
  try {
    const res = await createBillingPortalSession(m.customer, returnUrl);
    return res.ok ? res.url : null;
  } catch (err) {
    console.warn("[billing-portal] Stripe refused a portal session for customer", m.customer, err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Could this member actually arrange payment today, if they pressed the button?
 *
 * 🛑 IT EXISTS SO THE FINISH STEP NEVER DRAWS A GAP NOBODY CAN CLOSE. Without
 * Stripe keys nothing can close a "nothing will collect your renewal" gap, so
 * it is drawn only where the ask can be answered. Both routes out need the same two things:
 * `ownCardCaptureUrl` refuses `dormant` without keys and `no_price` without a
 * Stripe Price on the tier, and the OVERDUE member's "Renew now" goes through
 * `startJoin`, which prices off the same row. A member with a Billing Portal
 * but no Price on their tier is still stuck, so the Price is asked of
 * everybody.
 */
export async function ownCardCaptureAvailable(memberId: string): Promise<boolean> {
  if (!isStripeConfigured()) return false;
  const [ms] = await db
    .select({ priceId: membershipTiers.stripePriceId })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(eq(memberships.memberId, memberId))
    .orderBy(currentMembershipFirst())
    .limit(1);
  return Boolean(ms?.priceId);
}

/**
 * Where to send a member who has pressed a button to put a card on file: the
 * one decision behind "Add a payment card", "Visit Stripe for payments and invoices" and the welcome
 * journey's step 2b.
 *
 * 🛑 TWO FLOWS, CHOSEN BY WHETHER THEY HAVE A STRIPE CUSTOMER. The Billing
 * Portal cannot open without one, and members imported from WordPress have
 * none (#480), so they get hosted Checkout in `setup` mode, which creates the
 * customer, saves the card and charges nothing; the settlement then starts the
 * subscription from the renewal date they already have. A member WITH a
 * customer gets the portal, which manages the subscription as well as the card.
 *
 * On screen `no_price` and `overdue` are answered on their own; `dormant` (no
 * keys) and `error` land on the same card-page error.
 */
export type CardCaptureOutcome =
  | { ok: true; url: string }
  /** No Stripe keys. */
  | { ok: false; reason: "dormant" }
  /** Keys are live, but the member's tier has no Stripe Price — there is
   *  nothing to subscribe them to, so no card is asked for (docs/membership-tiers.md
   *  decision 9: a tier whose Price was never pasted in cannot be billed). */
  | { ok: false; reason: "no_price" }
  /** The year they paid for is over, so this is a renewal and not a card
   *  (`isOverdueRenewal`). Refused HERE as well as hidden on the pages: a
   *  setup-mode session anchors the subscription on a future renewal date, and
   *  theirs is in the past — there is nothing honest to build. The surfaces draw
   *  "Renew now" for exactly this member, so what reaches here is a stale form
   *  or a hand-made POST, and the answer is to put them back on the screen that
   *  offers the right thing. */
  | { ok: false; reason: "overdue" }
  /** Nothing to add a card to, or Stripe refused. */
  | { ok: false; reason: "error" };

export async function ownCardCaptureUrl(
  actor: Actor,
  urls: { successUrl: string; cancelUrl: string; portalReturnUrl: string },
): Promise<CardCaptureOutcome> {
  if (!actor?.id) return { ok: false, reason: "error" };
  if (!isStripeConfigured()) return { ok: false, reason: "dormant" };
  const [m] = await db
    .select({ customer: members.stripeCustomerId, email: members.email, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName })
    .from(members)
    .where(eq(members.id, actor.id))
    .limit(1);
  if (!m) return { ok: false, reason: "error" };

  // The portal path, swallow included: `createBillingPortalSession` has no
  // catch of its own and a customer minted in the other Stripe mode is
  // `resource_missing` to this key.
  if (m.customer) {
    const url = await ownBillingPortalUrl(actor, urls.portalReturnUrl);
    return url ? { ok: true, url } : { ok: false, reason: "error" };
  }

  // 🛑 AN OVERDUE MEMBER IS NOT ASKED FOR A CARD, THEY ARE ASKED TO RENEW. The
  // same predicate the pages draw their button from, so the refusal and the
  // label cannot disagree about who this is.
  const prompt = await ownCardPrompt(actor.id);
  if (prompt.overdue) return { ok: false, reason: "overdue" };

  // 🛑 THE PRICE IS CHECKED BEFORE STRIPE IS CALLED. Saving a card nothing can
  // collect on is worse than refusing: the member would believe their
  // membership renews itself, and `awaitsCard` would stop asking them. The
  // currency comes with it because Stripe refuses a `setup` session with
  // neither a currency nor a payment-method list, and the right currency is the
  // one the subscription this card will pay is billed in.
  const [ms] = await db
    .select({ priceId: membershipTiers.stripePriceId, currency: membershipTiers.currency })
    .from(memberships)
    // The tier the renewal is billed on: a staff move waiting for it is what
    // this card will pay for (the prompt and `start_autorenewal` read it too).
    .innerJoin(membershipTiers, eq(membershipTiers.id, renewalTierId))
    .where(eq(memberships.memberId, actor.id))
    .orderBy(currentMembershipFirst())
    .limit(1);
  if (!ms) return { ok: false, reason: "error" };
  if (!ms.priceId) return { ok: false, reason: "no_price" };

  try {
    const res = await createCardSetupCheckout({
      memberId: actor.id,
      email: m.email,
      name: nameOf(m) || null,
      currency: ms.currency || "gbp",
      successUrl: urls.successUrl,
      cancelUrl: urls.cancelUrl,
    });
    return res.ok ? { ok: true, url: res.url } : { ok: false, reason: "error" };
  } catch (err) {
    console.warn("[card-setup] Stripe refused a setup session for member", actor.id, err instanceof Error ? err.message : err);
    return { ok: false, reason: "error" };
  }
}

/** What the confirmation says: the card now on file, and the date the
 *  membership will next be billed. `renewsOn` is null when nothing was
 *  subscribed (see `start_autorenewal`), so the page states one fact rather
 *  than promise a renewal that is not set up. `last4` is null on the renewal
 *  path until the webhook has read the card off the subscription. */
export type SavedCard = { last4: string | null; renewsOn: string | null };

/**
 * What the member's current membership row can say about its own renewal, with
 * no Stripe call: the card on file and the date the next charge lands.
 *
 * 🛑 `renewsOn` IS NULL UNTIL A SUBSCRIPTION EXISTS, which is what stops both
 * confirmations promising a renewal nobody has arranged. Shared by the card
 * flow and the renewal flow so the two screens cannot describe the same row
 * differently.
 */
export async function ownRenewalFacts(actor: Actor): Promise<SavedCard | null> {
  if (!actor?.id) return null;
  const [ms] = await db
    .select({ last4: memberships.cardLast4, periodEnd: memberships.currentPeriodEnd, sub: memberships.stripeSubscriptionId })
    .from(memberships)
    .where(eq(memberships.memberId, actor.id))
    .orderBy(currentMembershipFirst())
    .limit(1);
  if (!ms) return null;
  return { last4: ms.last4, renewsOn: ms.sub && ms.periodEnd ? fullDate(ms.periodEnd) : null };
}

/**
 * Settle the card-setup session the member has just come back from, and read
 * back the two facts the confirmation states.
 *
 * 🛑 SETTLED HERE AS WELL AS IN THE WEBHOOK: the member is looking at the page
 * now, and a webhook that lands ten seconds later would leave them reading a
 * screen that says nothing about their card. `applySettlement` is idempotent,
 * so whichever arrives first does the work.
 *
 * Null when there is nothing to confirm (a session that is not this member's,
 * one never completed, or a Stripe refusal); the caller then draws the ask
 * again, since no card reached us.
 */
export async function claimOwnCardSetup(actor: Actor, sessionId: string): Promise<SavedCard | null> {
  if (!actor?.id) return null;
  try {
    // Refuses a session that is not this member's BEFORE settling it, so a
    // shared success URL cannot start somebody else's subscription.
    if (!(await claimCardSetupSession(sessionId, actor.id))) return null;
  } catch (err) {
    // A subscription Stripe refused throws out of the settlement so the webhook
    // 500s and Stripe retries — which is the recovery we want. The member's page
    // must not 500 with it: fall through and describe whatever did land.
    console.warn("[card-setup] settlement failed for member", actor.id, err instanceof Error ? err.message : err);
  }
  const [ms] = await db
    .select({ last4: memberships.cardLast4, periodEnd: memberships.currentPeriodEnd, sub: memberships.stripeSubscriptionId })
    .from(memberships)
    .where(eq(memberships.memberId, actor.id))
    .orderBy(currentMembershipFirst())
    .limit(1);
  if (!ms?.last4) return null;
  return { last4: ms.last4, renewsOn: ms.sub && ms.periodEnd ? fullDate(ms.periodEnd) : null };
}

// ── Abandoned-cart cleanup (recurring job — pg-boss cron) ────────────────────
// A self-serve join creates an account + a `pending` membership, then sends the
// person to Stripe Checkout. If they never pay, that `pending` row sits forever.
// This tidies them away once they're stale.

const PENDING_GRACE_DAYS = 7;

/** Delete abandoned-cart joins: self-serve `pending` memberships that never
 *  completed checkout — auto-renew intent (`startJoin` sets `auto`; admin-created
 *  pendings are `manual`, so they're spared), no Stripe subscription, never
 *  activated, and past the grace window. Members who hold an active membership are
 *  never touched (so a renewal-in-flight is safe). Testable core, no Stripe gate;
 *  deletes the dead membership row (the account stays — an account ≠ a member, so
 *  they aren't mislabelled "Former member").
 *
 *  🛑 AND FILES THEM BACK AS A CONTACT, in the same transaction, when that row
 *  was all they had. The join filed them `member` (a new joiner's record is
 *  created as one; a contact is moved by `ensureMembershipRow`), and `member`
 *  means somebody who holds or has held a membership: left alone, People would
 *  count a person who never paid among the members. `fileBackAsContact` leaves
 *  anybody with any other membership row or period as they are. Returns how
 *  many rows were removed. */
export async function expireStalePendingJoins(graceDays: number = PENDING_GRACE_DAYS): Promise<number> {
  const cutoff = new Date(Date.now() - graceDays * 24 * 60 * 60 * 1000);
  // An intervening staff update can keep the membership beyond the cart's lifetime.
  await db.delete(pendingJoinNames).where(lt(pendingJoinNames.createdAt, cutoff));
  const activeMembers = db.select({ id: memberships.memberId }).from(memberships).where(eq(memberships.status, "active"));
  return db.transaction(async (tx) => {
    const removed = await tx
      .delete(memberships)
      .where(
        and(
          eq(memberships.status, "pending"),
          eq(memberships.renewalType, "auto"),
          isNull(memberships.stripeSubscriptionId),
          isNull(memberships.startedAt),
          lt(memberships.createdAt, cutoff),
          // A retry has its own checkout lifetime, even on the last day of the original cart.
          notExists(tx.select({ id: pendingJoinNames.attemptId }).from(pendingJoinNames)
            .where(eq(pendingJoinNames.membershipId, memberships.id))),
          notInArray(memberships.memberId, activeMembers),
        ),
      )
      .returning({ id: memberships.id, memberId: memberships.memberId });
    await fileBackAsContact(tx, [...new Set(removed.map((r) => r.memberId))]);
    return removed.length;
  });
}

/** The recurring job's entry point. Dormant until Stripe is live — without
 *  checkout a `pending` membership means something else (manual setup), so we must
 *  not expire it. No-op + reports otherwise. */
export async function expireAbandonedJoins(): Promise<{ stripeLive: boolean; expired: number }> {
  if (!isStripeConfigured()) return { stripeLive: false, expired: 0 };
  const expired = await expireStalePendingJoins();
  if (expired > 0) console.info(`[pending-expiry] removed ${expired} abandoned-cart join(s).`);
  return { stripeLive: true, expired };
}

// ── Changing a member's tier ─────────────────────────────────────────────────

export type TierChangeResult = { ok: true; fromTier: string; toTier: string; summary: string };
// A staff move off a student tier is scheduled for the renewal date, not made
// now: see the branch in `changeMembershipTier` and pending-tier-move.ts.

/**
 * Move a member to another tier from their record. The tier moves now and the
 * money follows at their next renewal: a subscription swaps to the new tier's
 * Price with no proration, and a member who renews by hand pays the new tier's
 * price when they renew. The renewal date does not move.
 *
 * Stripe is called outside the transaction, and a refusal does not undo the
 * change: the entitlement is right, the summary says so, and
 * `bun run stripe:reprice` moves the subscription later.
 *
 * 🛑 A TIER THAT BILLS NOTHING (Life, or any £0 tier) HAS NO PRICE TO SWAP
 * ONTO, and it never lapses, so a subscription left running would charge the
 * old price every year for ever. The move turns its auto-renewal off (cancel
 * at period end: the year already paid for is kept and nothing is charged
 * again) and unhooks it from the membership. Unhooked inside the transaction,
 * BEFORE Stripe is told, because Stripe echoes the change back as
 * `customer.subscription.updated` with `cancel_at_period_end`, which settles as
 * `cancel_membership` on whichever row holds the subscription: still attached,
 * that would file a membership that never ends as cancelled.
 */
export async function changeMembershipTier(actor: Actor, memberId: string, input: { toSlug: string; now?: Date }): Promise<TierChangeResult> {
  assertSection(actor, "people", "write");
  const now = input.now ?? new Date();

  const readRow = async () => {
    const [r] = await db
      .select({
        membershipId: memberships.id,
        subscriptionId: memberships.stripeSubscriptionId,
        fromTierId: membershipTiers.id,
        fromSlug: membershipTiers.slug,
        fromName: membershipTiers.name,
        fromBillingInterval: membershipTiers.billingInterval,
        fromPricePennies: membershipTiers.pricePennies,
        fromAsksStillTraining: membershipTiers.asksStillTraining,
        fromStripePriceId: membershipTiers.stripePriceId,
        pendingTierId: memberships.pendingTierId,
        status: memberships.status,
        currentPeriodEnd: memberships.currentPeriodEnd,
      })
      .from(memberships)
      .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
      .where(eq(memberships.memberId, memberId))
      .orderBy(currentMembershipFirst(now))
      .limit(1);
    return r;
  };
  let row = await readRow();
  if (!row) throw new ServiceError("not_found", "This person has no membership to change.");

  const [to] = await db.select().from(membershipTiers).where(eq(membershipTiers.slug, input.toSlug)).limit(1);
  if (!to) throw new ServiceError("invalid", `Unknown tier "${input.toSlug}".`);
  if (to.slug === row.fromSlug) {
    // Naming the tier they are still on, while a move waits, is taking the move
    // back (and what an agent's Undo of a scheduled move asks for).
    if (row.pendingTierId) return { ok: true, ...(await cancelPendingTierMove(actor, memberId, { now })) };
    throw new ServiceError("invalid", "They're already on that tier.");
  }
  // 🛑 OFF A TIER THAT BILLS NOTHING, ONTO ONE THAT BILLS, NEEDS A DATE AHEAD.
  // Life has no subscription and usually no end date, and the renewal
  // reminders and the lapse run both work from that date: without one, the
  // new tier is never asked for and never lapses.
  const fromBillable = tierIsBillable({ billingInterval: row.fromBillingInterval, pricePennies: row.fromPricePennies });
  if (!fromBillable && tierIsBillable(to) && !(row.currentPeriodEnd && row.currentPeriodEnd > now)) {
    throw new ServiceError("invalid", "Set a renewal date first, then change the tier.");
  }

  // The open Checkout is closed before any move, now or scheduled
  // (`closeOpenCheckoutOrRefuse`). The record is read again after it: a payment
  // settled by its webhook between the first read and the close must not be
  // changed from a stale row (its subscription's Price, a move to Life's
  // cancel).
  await closeOpenCheckoutOrRefuse(memberId);
  row = (await readRow())!;
  if (!row) throw new ServiceError("not_found", "This person has no membership to change.");
  if (to.slug === row.fromSlug) throw new ServiceError("invalid", "They're already on that tier.");

  // 🛑 OFF A STUDENT TIER, ONTO ONE THAT BILLS, WAITS FOR THE RENEWAL DATE: a
  // student stays a student until their year is up. Nothing
  // moves today but the Price on their subscription, so the renewal bills the
  // new tier's fee (pending-tier-move.ts says why the Price goes now). A
  // membership with auto-renewal turned off (`cancelled`, period still
  // running) waits too: they are a member until that date. With no renewal
  // date ahead, or a membership not running, there is nothing to wait for and
  // the move is made now.
  const running = row.status === "active" || row.status === "cancelled";
  if (row.fromAsksStillTraining && !to.asksStillTraining && tierIsBillable(to) && running && row.currentPeriodEnd && row.currentPeriodEnd > now) {
    // A move already waiting keeps the Price it first replaced (or none, when
    // the subscription began on the waiting tier), for a cancel.
    const alreadyWaiting = row.pendingTierId != null;
    await db.update(memberships).set({ pendingTierId: to.id, pendingTierAfter: row.currentPeriodEnd, updatedAt: new Date() }).where(eq(memberships.id, row.membershipId));
    const on = fullDate(row.currentPeriodEnd);
    let summary = `${row.fromName} → ${to.name} on ${on}, at their renewal.`;
    const detail: Record<string, string> = { from: row.fromName, to: to.name, scheduledFor: row.currentPeriodEnd.toISOString() };
    if (row.subscriptionId && to.stripePriceId && isStripeConfigured()) {
      try {
        const prior = await updateSubscriptionTier(row.subscriptionId, to.stripePriceId);
        if (!alreadyWaiting && prior) await db.update(memberships).set({ pendingTierPriorPriceId: prior }).where(eq(memberships.id, row.membershipId));
      } catch (e) {
        summary += ` Stripe wouldn't take the new price (${e instanceof Error ? e.message : "unknown error"}), so the billing side needs a human before then.`;
        detail.stripe = "refused";
      }
    }
    const { recordAudit } = await import("./audit.js");
    await recordAudit({ actor, action: "member.tier_move_scheduled", subjectId: memberId, detail });
    return { ok: true, fromTier: row.fromName, toTier: to.name, summary };
  }

  const stoppingSubscription = tierIsBillable(to) ? null : row.subscriptionId;
  // The provenance row takes the summary as written here, so for a stopped
  // subscription it states only the move: whether Stripe agreed is not known yet.
  let summary = stoppingSubscription ? `${row.fromName} → ${to.name}.` : `${row.fromName} → ${to.name}. The new rate applies from their next renewal.`;
  await db.transaction(async (tx) => {
    await tx
      .update(memberships)
      .set({ tierId: to.id, ...NO_PENDING_MOVE, ...(stoppingSubscription ? { stripeSubscriptionId: null, renewalType: "manual" as const } : {}), updatedAt: new Date() })
      .where(eq(memberships.id, row.membershipId));
    await recordTierChange(tx, actor, {
      memberId,
      membershipId: row.membershipId,
      fromTierId: row.fromTierId,
      toTierId: to.id,
      reason: "change",
      context: summary,
      changedAt: now,
    });
  });

  const detail: Record<string, string> = { from: row.fromName, to: to.name };
  if (stoppingSubscription) {
    // Dormant Stripe has nothing to tell, so only a live refusal is one.
    const refused = isStripeConfigured() && !(await setSubscriptionAutoRenew(stoppingSubscription, false));
    summary += refused ? " Stripe wouldn't turn off auto-renewal, so the billing side needs a human." : " Auto-renewal is off, so their card won't be charged again.";
    detail.autoRenewal = refused ? "still on, turn it off in Stripe" : "turned off";
    detail.subscription = stoppingSubscription;
  } else if (row.subscriptionId && to.stripePriceId && isStripeConfigured()) {
    try {
      await updateSubscriptionTier(row.subscriptionId, to.stripePriceId);
    } catch (e) {
      summary += ` Stripe wouldn't take the change (${e instanceof Error ? e.message : "unknown error"}), so the billing side needs a human.`;
    }
  }

  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action: "member.tier_changed", subjectId: memberId, detail });

  return { ok: true, fromTier: row.fromName, toTier: to.name, summary };
}

// ── The student check, answered at renewal ───────────────────────────────────

/**
 * Whether this member should be asked "are you still in training?", and what they've
 * already said.
 *
 * The answer sets the rate for the COMING year: a member who has finished moves
 * tier at once (`applyStudentTierMove`), and nothing is charged now.
 */
export type StudentCheck = {
  /**
   * Ask them NOW: the tier asks the question AND their year is close enough to
   * an end for the answer to be about anything.
   *
   * 🛑 The answer sets the rate for the NEXT renewal, so asked on day one, or
   * during a free year, it is a question about nothing. The window is the
   * renewal reminders' own (`MEMBERSHIP_INTRO_OFFSETS` /
   * `MEMBERSHIP_MANUAL_OFFSETS`), so the question appears on the account when
   * the email raises it.
   *
   * `false` hides the card on /account and takes /account/student-status to its
   * "not yet" branch, NOT to "this isn't for you", which would be false.
   */
  applicable: boolean;
  /** The tier asks the question at all, whenever it is due. What tells the
   *  "not yet" reader apart from the "not for you" one.
   *
   *  🛑 FALSE FOR A MEMBERSHIP WITH NO END DATE. It never renews, so the
   *  question is never due and "not yet" would promise one that never comes,
   *  with no date to name. */
  asked: boolean;
  /** The training tier they're on now. */
  currentTier: string | null;
  /**
   * When the membership next needs money.
   *
   * 🛑 NULL DURING A GRANTED FREE YEAR, so nothing can say it "renews". Nothing
   * renews: there is no card and no subscription, the year ends and the member
   * is asked for one (docs/membership-tiers.md (d)(ii)). `freeUntil` below is
   * the date to state instead, and the page says a different sentence about it.
   */
  renewsOn: string | null;
  /** Nothing will collect that renewal until a payment card is added: the same
   *  fact the account card carries, so the two screens cannot disagree. */
  awaitingCard: boolean;
  /** The day a granted free year ends. Null for an ordinary paid membership. */
  freeUntil: string | null;
  /** What the tier costs once the free year is over, in pence — the number the
   *  "not yet" sentence needs and the one thing on this page that must never be
   *  a literal. */
  pricePennies: number | null;
  answeredAt: string | null;
  stillTraining: boolean | null;
  /** The slug of the tier they chose, resolved from `student_next_tier_id`.
   *  Null once the tier it named has gone. */
  nextTierSlug: string | null;
  /** The full tiers they could move to, with prices, for the choice. */
  options: { id: string; slug: string; name: string; pricePennies: number }[];
};

export async function getStudentCheck(actor: Actor, now: Date = new Date()): Promise<StudentCheck> {
  const none: StudentCheck = { applicable: false, asked: false, currentTier: null, renewsOn: null, awaitingCard: false, freeUntil: null, pricePennies: null, answeredAt: null, stillTraining: null, nextTierSlug: null, options: [] };
  if (!actor?.id) return none;

  // The tier they CHOSE, joined separately from the tier they are ON — two
  // different rows of the same table, so the second needs its own alias.
  const nextTier = alias(membershipTiers, "next_tier");
  const [row] = await db
    .select({
      status: memberships.status,
      periodEnd: memberships.currentPeriodEnd,
      answeredAt: memberships.studentCheckAnsweredAt,
      stillTraining: memberships.studentStillTraining,
      nextTierSlug: nextTier.slug,
      tierId: membershipTiers.id,
      tierName: membershipTiers.name,
      pricePennies: membershipTiers.pricePennies,
      introductoryUntil: memberships.introductoryUntil,
      asksStillTraining: membershipTiers.asksStillTraining,
      sub: memberships.stripeSubscriptionId,
      pendingTierId: memberships.pendingTierId,
    })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .leftJoin(nextTier, eq(nextTier.id, memberships.studentNextTierId))
    .where(eq(memberships.memberId, actor.id))
    // 🛑 THE CURRENT ROW, LIKE EVERY OTHER READ IN THIS FILE: a member can hold
    // a cancelled row from a previous join beside the live one, and `limit(1)`
    // with no order is whatever Postgres hands back first.
    .orderBy(currentMembershipFirst(now))
    .limit(1);

  // 🛑 THE TIER SAYS WHETHER IT ASKS (`asks_still_training`), not the slug
  // `student`, so any training-shaped tier added on the tiers screen is asked
  // too. A live membership is still required; everyone else sees nothing.
  if (!row || !row.asksStillTraining || row.status !== "active") return none;
  // A staff move off the tier is waiting for the renewal: the rate is decided,
  // so nothing is asked (the reminder does not ask either).
  if (row.pendingTierId) return none;

  // 🛑 WITHIN THE WINDOW, OR NOT YET. The answer sets the rate for the next
  // renewal, so it is worth asking only when that renewal is in sight. The
  // offsets are the reminder job's own, so the account card and the email
  // raise it together; the free-year cadence opens two months out rather than
  // one, which is why the list is chosen here.
  const onFreeYear = inIntroductoryPeriod(row.introductoryUntil, now);
  const offsets = onFreeYear ? MEMBERSHIP_INTRO_OFFSETS : MEMBERSHIP_MANUAL_OFFSETS;
  const daysLeft = row.periodEnd ? daysUntil(row.periodEnd.getTime(), now.getTime()) : null;
  // No end date at all is a granted membership that never expires, and there is
  // no renewal for the answer to be about.
  const dueNow = daysLeft != null && daysLeft <= Math.max(...offsets);

  const options = await db
    .select({ id: membershipTiers.id, slug: membershipTiers.slug, name: membershipTiers.name, pricePennies: membershipTiers.pricePennies })
    .from(membershipTiers)
    // What a finishing student can move UP to: an active tier that bills and
    // does not itself ask the question. A tier that bills nothing was granted
    // rather than chosen (so Life is never offered), and a tier that asks "are
    // you still in training?" is a training rate; that clause also excludes the
    // tier they are on, because reaching this line means it asks.
    //
    // 🛑 AND NOT AN ARCHIVED TIER. Archiving clears `public_joinable` and leaves
    // `active` alone (build step 5), so without this the picker would offer a
    // retired tier the office cannot act on.
    .where(
      and(
        eq(membershipTiers.active, true),
        isNull(membershipTiers.archivedAt),
        gt(membershipTiers.pricePennies, 0),
        eq(membershipTiers.asksStillTraining, false),
      ),
    );

  return {
    applicable: dueNow,
    asked: onFreeYear || row.periodEnd != null,
    currentTier: row.tierName,
    // Nothing renews during a granted free year, so there is no renewal date to
    // state — `freeUntil` is the date, and it carries a different sentence.
    renewsOn: onFreeYear || !row.periodEnd ? null : londonDayKey(row.periodEnd),
    // 🛑 THE DATE IS TRUE AND THE VERB IS NOT for a cardless member: the year
    // runs out then, but nothing renews until a card is added, and the
    // sentence needs this to say so.
    awaitingCard: !onFreeYear && row.sub == null,
    freeUntil: onFreeYear && row.introductoryUntil ? londonDayKey(row.introductoryUntil) : null,
    pricePennies: row.pricePennies,
    answeredAt: row.answeredAt ? row.answeredAt.toISOString() : null,
    stillTraining: row.stillTraining,
    nextTierSlug: row.nextTierSlug,
    options: options.sort((a, b) => a.pricePennies - b.pricePennies),
  };
}

/**
 * Record the member's answer. Changes NOTHING about what they pay today: the
 * caller then runs `applyStudentTierMove`, which moves a member who has finished
 * onto the tier they chose at once, and the new rate applies from their next
 * renewal.
 *
 * Re-answerable on purpose: someone who ticks the wrong box, or whose circumstances
 * change between answering and renewing, must be able to correct it without ringing
 * the office.
 */
export async function answerStudentCheck(actor: Actor, input: { stillTraining: boolean; nextTierSlug?: string; now?: Date }): Promise<StudentCheck> {
  if (!actor?.id) throw new ServiceError("forbidden", "Sign in to answer this.");
  // 🛑 ONE CLOCK FOR THE PAIR. `getStudentCheck` decides whether the question is
  // due yet, and this refuses an answer to a question that is not — so they must
  // be asked as of the same instant, or a test can arrange a membership the
  // reader is shown a form for and the save then rejects.
  const now = input.now ?? new Date();
  const current = await getStudentCheck(actor, now);
  if (!current.applicable) throw new ServiceError("invalid", "This question doesn't apply to your membership.");

  let chosen: { id: string; slug: string } | null = null;
  if (!input.stillTraining) {
    // "Finished" needs a destination — otherwise the answer is unactionable and the
    // office is left guessing which rate to renew them at.
    chosen = current.options.find((o) => o.slug === input.nextTierSlug) ?? null;
    if (!chosen) throw new ServiceError("invalid", "Choose which membership you'll move to.");
  }

  // 🛑 THE ROW THE QUESTION WAS ASKED ABOUT, NOT EVERY ROW THE MEMBER HAS: a
  // member who rejoined has an old cancelled row too, and `getStudentCheck`
  // reads one row, so the pair must read and write the same membership.
  const membershipId = await currentMembershipId(actor.id, now);
  if (!membershipId) throw new ServiceError("invalid", "This question doesn't apply to your membership.");

  await db
    .update(memberships)
    .set({
      studentCheckAnsweredAt: new Date(),
      studentStillTraining: input.stillTraining,
      studentNextTierId: chosen?.id ?? null,
      updatedAt: new Date(),
    })
    .where(eq(memberships.id, membershipId));

  return getStudentCheck(actor, now);
}

/**
 * What the ANNUAL round's payment step states: the year about to be taken,
 * from the card that will take it.
 *
 * 🛑 A DIFFERENT QUESTION FROM `ownCardPrompt`, which answers "does this member
 * need to add a card?" and says nothing about a member who has one. In the
 * annual round they are the MAIN case: the step shows the card, the date and
 * the amount so the renewal is not the first they hear of it; a confirmation,
 * not a purchase. Widening `ownCardPrompt` would make "needed" mean two things
 * on two screens.
 *
 * 🛑 `movedFrom` IS READ FROM THE PROVENANCE ROW, NOT RECOMPUTED. This is the
 * one screen where somebody may be charged MORE than last year (a student who
 * has just said they finished training), so it states what actually happened
 * to their record (`membership_tier_changes`, written by
 * `applyStudentTierMove`) rather than inferring it from an answer that may
 * have changed.
 */
export type RenewalPrompt = {
  tierName: string;
  tierSlug: string;
  /** The tier's own price, formatted ("£50"), plus its interval ("year"). */
  price: string;
  interval: string | null;
  /** When the current period ends, formatted, or null. */
  renewsOn: string | null;
  /** Whether Stripe will take it without the member doing anything. */
  autoRenews: boolean;
  /** The card that will take it — "Visa ending 4242" — or null. */
  card: string | null;
  /** The tier they have just moved OFF, when they have. */
  movedFrom: { name: string; price: string } | null;
  /** A life member: nothing is taken, ever. The step is absent for them, and
   *  this is the belt to that braces — a caller that renders it anyway states
   *  the truth rather than "£0 a year". */
  billable: boolean;
};

export async function ownRenewalPrompt(memberId: string, now: Date = new Date()): Promise<RenewalPrompt | null> {
  const heldTier = alias(membershipTiers, "held_tier");
  const [ms] = await db
    .select({
      renewalType: memberships.renewalType,
      currentPeriodEnd: memberships.currentPeriodEnd,
      cancelAt: memberships.cancelAt,
      sub: memberships.stripeSubscriptionId,
      cardBrand: memberships.cardBrand,
      cardLast4: memberships.cardLast4,
      tierId: memberships.tierId,
      pendingTierId: memberships.pendingTierId,
      tierName: membershipTiers.name,
      tierSlug: membershipTiers.slug,
      pricePennies: membershipTiers.pricePennies,
      billingInterval: membershipTiers.billingInterval,
      heldName: heldTier.name,
      heldPricePennies: heldTier.pricePennies,
    })
    .from(memberships)
    // 🛑 The tier the renewal is billed on: a staff move waiting for it is
    // stated as the membership, with the tier they hold now as "Was".
    .innerJoin(membershipTiers, eq(membershipTiers.id, renewalTierId))
    .innerJoin(heldTier, eq(heldTier.id, memberships.tierId))
    .where(eq(memberships.memberId, memberId))
    .orderBy(currentMembershipFirst(now))
    .limit(1);
  if (!ms) return null;
  const waiting = ms.pendingTierId != null && ms.pendingTierId !== ms.tierId;

  // The most recent move ONTO the tier they now hold. Bounded to this cycle so
  // a member who changed tier three years ago is not told about it at every
  // renewal for the rest of their membership.
  const cycleStart = new Date((ms.currentPeriodEnd?.getTime() ?? now.getTime()) - 365 * 86_400_000);
  const fromTier = alias(membershipTiers, "moved_from_tier");
  const [moved] = waiting
    ? [{ name: ms.heldName, pricePennies: ms.heldPricePennies }]
    : await db
    .select({ name: fromTier.name, pricePennies: fromTier.pricePennies })
    .from(membershipTierChanges)
    .innerJoin(fromTier, eq(fromTier.id, membershipTierChanges.fromTierId))
    .where(
      and(eq(membershipTierChanges.memberId, memberId), eq(membershipTierChanges.toTierId, ms.tierId), gt(membershipTierChanges.changedAt, cycleStart)),
    )
    .orderBy(desc(membershipTierChanges.changedAt))
    .limit(1);

  return {
    tierName: ms.tierName,
    tierSlug: ms.tierSlug,
    price: tierPrice(ms.pricePennies),
    interval: ms.billingInterval,
    renewsOn: ms.currentPeriodEnd ? fullDate(ms.currentPeriodEnd) : null,
    autoRenews: ms.renewalType === "auto" && !ms.cancelAt && ms.sub != null,
    card: ms.cardBrand && ms.cardLast4 ? cardLabel(ms.cardBrand, ms.cardLast4) : null,
    movedFrom: moved ? { name: moved.name, price: tierPrice(moved.pricePennies) } : null,
    billable: tierIsBillable({ billingInterval: ms.billingInterval, pricePennies: ms.pricePennies }),
  };
}

/**
 * What this member ANSWERED to the still-training question, readable after the
 * answer has been acted on.
 *
 * 🛑 `getStudentCheck` CANNOT ANSWER THIS ONCE THE MOVE HAS HAPPENED: it
 * returns empty when the member's tier does not ask the question, and a member
 * just moved onto UK member is on such a tier. The wizard step stays in the
 * rail for the rest of the cycle (`wizardShapeFor`), so it reads this instead.
 *
 * Reads the columns rather than the tier's flag, because the answer is a fact
 * about the member's year and outlives the tier that prompted it.
 */
export type StudentAnswer = {
  stillTraining: boolean;
  movingTo: string | null;
  currentTier: string;
  /** Staff moved them off the tier and it waits for the renewal, whatever they answered: the tier and price they renew as. */
  waitingMove: { tierName: string; price: string; interval: string | null } | null;
};

export async function ownStudentAnswer(memberId: string): Promise<StudentAnswer | null> {
  const nextTier = alias(membershipTiers, "answered_next_tier");
  const waiting = alias(membershipTiers, "waiting_tier");
  const [row] = await db
    .select({
      stillTraining: memberships.studentStillTraining,
      currentTier: membershipTiers.name,
      movingTo: nextTier.name,
      waitingName: waiting.name,
      waitingPennies: waiting.pricePennies,
      waitingInterval: waiting.billingInterval,
    })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .leftJoin(nextTier, eq(nextTier.id, memberships.studentNextTierId))
    .leftJoin(waiting, eq(waiting.id, memberships.pendingTierId))
    .where(eq(memberships.memberId, memberId))
    .orderBy(currentMembershipFirst())
    .limit(1);
  if (!row) return null;
  // A staff move waiting for the renewal decides the rate whatever they
  // answered (their own "finished" answer would have cleared it): the step
  // states the tier they renew as, never the answer.
  const waitingMove = row.waitingName ? { tierName: row.waitingName, price: tierPrice(row.waitingPennies ?? 0), interval: row.waitingInterval } : null;
  if (row.stillTraining == null) return waitingMove ? { stillTraining: true, movingTo: null, currentTier: row.currentTier, waitingMove } : null;
  return { stillTraining: row.stillTraining, movingTo: row.movingTo, currentTier: row.currentTier, waitingMove };
}

/**
 * Move a member who has finished training onto the tier they chose, in their
 * own renewal journey with no office step: the renewal charges the new rate.
 *
 * 🛑 IT MOVES THE TIER RATHER THAN TEACHING EACH PAYMENT PATH ABOUT THE
 * DESTINATION, so one change covers four member shapes. Every path downstream
 * already prices off `memberships.tier_id`:
 *
 *  - a manual member inside their window gets card capture, and
 *    `start_autorenewal` (services/stripe.ts) starts the subscription on
 *    `membershipTiers.stripePriceId` joined through this very column, anchored
 *    on their existing renewal date;
 *  - an OVERDUE member presses "Renew now", and `startJoin` resolves the tier
 *    with `ownRenewalTier(own.tierSlug)`: the row, deliberately, not the form;
 *  - a student ending a granted free year is the first case with no card at all;
 *  - an auto-renewer already has a subscription, which is the one path the row
 *    alone cannot move, so the Price is swapped below.
 *
 * 🛑 THE DESTINATION IS READ FROM THE MEMBER'S ROW, never from a form field:
 * `answerStudentCheck` validated it against `getStudentCheck().options`
 * (active, unarchived, priced above zero, `asks_still_training = false`), so
 * "the row is the fact; the form is a suggestion" still holds.
 *
 * The Price swaps with no proration (`updateSubscriptionTier`): nothing is
 * billed today, and they meet the new rate at their own next renewal.
 */
export async function applyStudentTierMove(actor: Actor, now: Date = new Date()): Promise<{ moved: boolean; fromTier: string | null; toTier: string | null }> {
  const none = { moved: false, fromTier: null, toTier: null };
  if (!actor?.id) return none;

  const nextTier = alias(membershipTiers, "next_tier");
  const [row] = await db
    .select({
      membershipId: memberships.id,
      fromTierId: memberships.tierId,
      fromName: membershipTiers.name,
      subscriptionId: memberships.stripeSubscriptionId,
      stillTraining: memberships.studentStillTraining,
      toTierId: memberships.studentNextTierId,
      toName: nextTier.name,
      toPriceId: nextTier.stripePriceId,
      toActive: nextTier.active,
      toArchivedAt: nextTier.archivedAt,
    })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .leftJoin(nextTier, eq(nextTier.id, memberships.studentNextTierId))
    // 🛑 THIS MEMBER'S ROW: without the `where`, `.limit(1)` would move the
    // newest membership in the whole table.
    .where(eq(memberships.memberId, actor.id))
    // The order `ownCardPrompt`, `ownRenewalFacts` and `getAccountSummary` all
    // use, so the row that moves is the row the member was shown.
    .orderBy(currentMembershipFirst(now))
    .limit(1);

  // Still training, never asked, or asked and given no destination: nothing to
  // apply. `answerStudentCheck` refuses a "finished" with no tier, so the null
  // case here is an unanswered question rather than a half-answered one.
  if (!row || row.stillTraining !== false || !row.toTierId || !row.toName) return none;
  // Already there — a second visit to the step, or a member who answered, moved,
  // and came back to look. `recordTierChange` throws on from === to, and a
  // provenance row saying somebody moved to where they already were is worse
  // than no row.
  if (row.toTierId === row.fromTierId) return { moved: false, fromTier: row.fromName, toTier: row.toName };
  // A tier retired between the answer and the renewal. The FK is ON DELETE
  // RESTRICT so the row cannot dangle, but archiving is not deleting, and
  // renewing somebody onto a tier the Society has withdrawn is worse than
  // leaving them where they are for the office to see.
  if (!row.toActive || row.toArchivedAt != null) return none;

  const context = `Finished training: ${row.fromName} → ${row.toName}, at the member's own answer. The new rate applies from their next renewal.`;

  // The provenance row commits WITH the move or neither does (the rule
  // `recordTierChange` sets out): a move whose provenance did not write would
  // quietly become permanent. `current_period_end` is untouched, so the
  // renewal DATE survives, as for an office-made change.
  await db.transaction(async (tx) => {
    // The member's own answer supersedes a staff move waiting for the renewal.
    await tx.update(memberships).set({ tierId: row.toTierId!, ...NO_PENDING_MOVE, updatedAt: now }).where(eq(memberships.id, row.membershipId));
    await recordTierChange(tx, actor, {
      memberId: actor.id!,
      membershipId: row.membershipId,
      fromTierId: row.fromTierId,
      toTierId: row.toTierId!,
      reason: "change",
      context,
      changedAt: now,
    });
  });

  // Outside the transaction, and best-effort, for the reason
  // `changeMembershipTier` gives: a Stripe failure must not roll back the tier
  // change, because unbilled money is a smaller problem than a member paying for
  // something they cannot use. A member with no subscription needs nothing here
  // — their card capture or their renewal reads the row we have just moved.
  if (row.subscriptionId && row.toPriceId && isStripeConfigured()) {
    try {
      await updateSubscriptionTier(row.subscriptionId, row.toPriceId);
    } catch (err) {
      // 🛑 ON THE RECORD, NOT ONLY IN A LOG: the subscription goes on charging
      // the old fee at the next renewal, and nobody reads the server's log.
      // The office's own tier change says "needs a human" for the same failure.
      const { recordAudit } = await import("./audit.js");
      await recordAudit({
        actor,
        action: "membership.tier_price_not_moved",
        subjectId: actor.id,
        detail: { from: row.fromName, to: row.toName, subscription: row.subscriptionId, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  return { moved: true, fromTier: row.fromName, toTier: row.toName };
}
