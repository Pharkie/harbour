// Pure cadence + due-window logic for renewal reminders. The DB queries and the
// actual send live in services/renewal-reminders.ts; this module is pure (no
// DB/env) so the date arithmetic is unit-testable in isolation. See
// docs/renewal-reminders.md.

import { roundDeadline, roundYearDays, type UkcpRound } from "./registration-cycle.js";

const DAY_MS = 86_400_000;

// The agreed cadence. Each number is DAYS BEFORE the target date; each offset
// fires once within its own band (see dueOffset).
export const MEMBERSHIP_AUTO_OFFSETS: readonly number[] = [14]; // courtesy notice — Stripe will charge
export const MEMBERSHIP_MANUAL_OFFSETS: readonly number[] = [30, 7]; // member must act to renew
export const REGISTRATION_OFFSETS: readonly number[] = [30, 14, 7]; // UKCP renewal

/**
 * The end of a granted free first year — its own cadence, and the reason is the
 * inversion decision 4 caused.
 *
 * 🛑 THE ORDINARY CADENCE ASSUMES SOMETHING WILL HAPPEN IF THE MEMBER DOES
 * NOTHING. An auto-renewer's card is charged; a manual renewer has paid the
 * Society before and knows the drill. A member finishing a card-less free year
 * has done neither: there is no card to charge, no habit of paying, and no
 * transaction of any kind in their history. If they miss the email they lapse in
 * silence, having been a member for a year — which is a worse outcome for the
 * Society than the surprise charge the card-at-join model risked, and an
 * invisible one (docs/membership-tiers.md (d)).
 *
 * So it starts two months out rather than one, and asks three times rather than
 * twice. Three is where it stops: a fourth would be nagging somebody about a
 * membership they were given, and the manual pair below is already the shape the
 * Society uses for "you must act".
 */
export const MEMBERSHIP_INTRO_OFFSETS: readonly number[] = [60, 30, 7];

/**
 * The annual round for a membership NOBODY BILLS — Life today, and any future
 * tier priced at zero or granted with no billing interval (`tierIsBillable` in
 * lib/membership-tiers.ts decides, never a slug).
 *
 * 🛑 A LIFE MEMBER WALKS THE ANNUAL ROUND LIKE EVERYONE ELSE, just with no
 * payment. Every other cadence here is dated off a renewal, and a granted
 * membership has none, so without this offset a life member would be absent
 * from the query that builds the list.
 *
 * 🛑 THE TARGET IS THE ANNIVERSARY, WHICH CLOSES THEIR CYCLE RATHER THAN
 * EXPIRING THEIR MEMBERSHIP. `lifeCycleEnd` (lib/renewal-cycle.ts) rolls to the
 * next anniversary of `memberships.started_at`, and the cycle a member is asked
 * to confirm runs from one anniversary to the next. So T-30 is the last call
 * before the year they owe a check runs out, not a countdown to anything
 * expiring: nothing lapses, no money is taken, and the membership is unaffected
 * either way.
 *
 * 🛑 ONE OFFSET, NOT THE MANUAL PAIR. 30 matches
 * `MEMBERSHIP_MANUAL_OFFSETS`'s opening notice because the shape of the errand
 * is the same — only the member can do it, and nobody is charging a card on
 * their behalf — and it is the cadence `renewalOffsetsFor` already reads an
 * unbillable membership against in services/required-actions.ts, so the banner
 * and the email open on the same day. But the manual renewer's second notice at
 * T-7 exists because their membership ENDS if they ignore it, and a life
 * member's does not. A second chase would be nagging somebody about a
 * membership the Society gave them for ever. Same reasoning, and the same
 * answer, as `CARD_EXPIRY_OFFSETS` below.
 *
 * 🛑 AND IT IS DATED PER MEMBER. An annual ask with no member's date on it
 * selects every active member on one morning. `started_at` is the member's own,
 * and anniversaries are spread across the calendar, so this list is a trickle
 * by construction: there is no day on which every life member is due.
 */
export const ANNUAL_CHECK_OFFSETS: readonly number[] = [30];

/**
 * The saved card is about to run out — one notice, about a month ahead.
 *
 * 🛑 ONE, AND ONE ONLY. Stripe's own expiring-card email (off: every member
 * email is the Society's) sends *"1 month before your customer's card on file
 * expires"* (https://docs.stripe.com/billing/revenue-recovery/customer-emails),
 * and matching that is deliberate rather than imitative: a month is long enough
 * to find the new card that is already in the member's wallet, and short enough
 * that they have it. A second chase would land on somebody who either did it or
 * has decided not to, and the renewal notices already cover the consequence.
 */
export const CARD_EXPIRY_OFFSETS: readonly number[] = [30];

/**
 * The instant a card stops working, from Stripe's two numbers.
 *
 * 🛑 A CARD DOES NOT EXPIRE ON ITS EXPIRY DATE — it is good THROUGH THE LAST DAY
 * of the month printed on it, so an 10/27 card is usable all through October
 * 2027 and dead on 1 November. `Date.UTC` counts months from zero, so passing
 * the one-based `exp_month` straight in lands on the first of the FOLLOWING
 * month, which is exactly the boundary wanted. Off by a month, every notice
 * would go a month early, each wrong in a way the member could see.
 *
 * Null for anything that is not a real month/year pair: the columns are nullable
 * (a card captured before migration 20260906T105249 has neither), and a
 * half-filled row must be skipped rather than guessed at.
 */
export function cardExpiryMs(expMonth: number | null, expYear: number | null): number | null {
  if (expMonth == null || expYear == null) return null;
  if (!Number.isInteger(expMonth) || !Number.isInteger(expYear)) return null;
  if (expMonth < 1 || expMonth > 12) return null;
  // Stripe's `exp_year` is "Four-digit number representing the card's expiration
  // year"; anything outside that is not a year Stripe sent.
  if (expYear < 1000 || expYear > 9999) return null;
  return Date.UTC(expYear, expMonth, 1);
}

/** Whole days from `now` until `target`, rounded UP (so a target 0–1 day away
 *  reads as 1, and a target already reached reads as ≤ 0). */
export function daysUntil(targetMs: number, nowMs: number): number {
  return Math.ceil((targetMs - nowMs) / DAY_MS);
}

/** The single due offset for `now`, or null if nothing is due. An offset D fires
 *  while `daysUntil` sits in its band — (next-tighter-offset, D] — so each
 *  reminder sends once as the date approaches; a daily cron re-running the same
 *  day lands in the same band (the send log enforces once-only across days).
 *  Past the target (daysUntil ≤ 0) nothing is due — lapsing is separate
 *  (services/lapse-memberships.ts). */
export function dueOffset(offsets: readonly number[], targetMs: number, nowMs: number): number | null {
  const d = daysUntil(targetMs, nowMs);
  if (d <= 0) return null;
  const sorted = [...offsets].sort((a, b) => b - a); // loosest first
  for (let i = 0; i < sorted.length; i++) {
    const hi = sorted[i]!;
    const lo = sorted[i + 1] ?? 0;
    if (d <= hi && d > lo) return hi;
  }
  return null; // further out than the loosest offset — too early
}

/**
 * Whether this renewal reminder should carry the "are you still in training?"
 * question instead of the plain one.
 *
 * 🛑 THE TIER SAYS SO — `membership_tiers.asks_still_training`, not a slug. A
 * slug literal here and another in services/membership.ts would agree only by
 * luck, and a second training-shaped tier added on the tiers screen would never
 * be asked. docs/membership-tiers.md, hard-coded list rows 8-9.
 *
 * **Asked at renewal only** — no separate annual check and no chase list — so
 * the ask rides the reminder the member already gets.
 *
 * It stops once they've answered FOR THIS CYCLE. Without that test, someone who
 * answered in week one would be asked again by every later reminder in the same
 * run-up (a manual renewer gets two), which reads as "we didn't receive your
 * answer" and produces exactly the phone call the feature exists to avoid.
 *
 * "This cycle" is answered-since-the-last-renewal. Memberships store only
 * `current_period_end`, and the periods are annual, so the cycle opened a year
 * before it closes. An answer older than that belongs to last year's question.
 */
export function needsStudentCheck(input: { asksStillTraining: boolean; answeredAt: Date | null; currentPeriodEnd: Date }): boolean {
  if (!input.asksStillTraining) return false;
  if (!input.answeredAt) return true;
  const cycleStartMs = input.currentPeriodEnd.getTime() - 365 * DAY_MS;
  return input.answeredAt.getTime() < cycleStartMs;
}

/**
 * Is the period now closing the member's granted FREE one?
 *
 * 🛑 THE COMPARISON, NOT THE PRESENCE OF THE STAMP. `introductory_until` is
 * written once at join and never cleared, so a member who has since paid still
 * carries it — reading "is it set?" would send them the year-one email every
 * year for the rest of their membership, asking for a card they gave us in 2027.
 * A paid renewal pushes `current_period_end` PAST the stamp, so the period
 * ending is the free one only while it has not yet been overtaken.
 *
 * Pure, and separate from the send so the one thing this feature turns on can be
 * asserted without a database.
 */
export function isFirstYearEnding(input: { introductoryUntil: Date | null; currentPeriodEnd: Date }): boolean {
  return input.introductoryUntil != null && input.currentPeriodEnd.getTime() <= input.introductoryUntil.getTime();
}

/** The three cadences a billable membership's renewal runs on. */
export type MembershipCadence = "free-year" | "auto" | "manual";

/**
 * Which cadence a billable membership's renewal reminders run on, from what
 * will collect the renewal.
 *
 * 🛑 THE SUBSCRIPTION DECIDES, AND IT IS ASKED FIRST. With nothing charging the
 * membership, the member is the only one who can act: a free year ending gets
 * the free year's own cadence and its email asking for a payment card, anything
 * else the manual pair. That includes an `auto` row with no subscription, the
 * WordPress import's shape. Not the card: card capture writes `card_last4`
 * before it asks Stripe for the subscription, so a refused subscription leaves
 * a card with nothing collecting on it (`awaitsCard`, lib/membership-renewal.ts).
 *
 * 🛑 A FREE-YEAR MEMBER WHO ADDED A CARD IS AN AUTO-RENEWER. Card capture
 * anchors their subscription on `introductory_until`, and nothing moves
 * `current_period_end` until the first invoice is paid, so `isFirstYearEnding`
 * stays true to the last day of the free year. But Stripe charges that card when
 * the year ends: they get the auto-renewer's notice a fortnight out, never the
 * year-one email asking for the card they gave us.
 *
 * Shared by the reminder job and the renewal banner
 * (`renewalIsDue`, services/required-actions.ts), so the email and the banner
 * open on the same day.
 */
export function membershipCadence(input: {
  introductoryUntil: Date | null;
  currentPeriodEnd: Date;
  hasSubscription: boolean;
  renewalType: string;
}): MembershipCadence {
  if (!input.hasSubscription) return isFirstYearEnding(input) ? "free-year" : "manual";
  return input.renewalType === "auto" ? "auto" : "manual";
}

/** The offsets each cadence sends on. */
export function membershipCadenceOffsets(cadence: MembershipCadence): readonly number[] {
  if (cadence === "free-year") return MEMBERSHIP_INTRO_OFFSETS;
  return cadence === "auto" ? MEMBERSHIP_AUTO_OFFSETS : MEMBERSHIP_MANUAL_OFFSETS;
}

/** The advisory UKCP renewal deadline for the round year ending in `year`:
 *  `roundDeadline`, 30 June `year` in the June round and 31 October `year` in
 *  the October round. Reminders count down to it. (The real submission deadline
 *  is advisory and late renewals are never blocked — this date only paces the
 *  reminders.) */
export function registrationDeadlineMs(year: number, round: UkcpRound): number {
  return Date.parse(`${roundDeadline(year, round)}T00:00:00Z`);
}

/**
 * The five-year re-accreditation's heads-up goes as the year it covers begins
 * (1 June or 1 October, a year before it is due), so a registrant knows from
 * the first day that every CPD activity of that year needs its evidence.
 *
 * 🛑 A WINDOW, NOT A DAY: the first 30 days of the year. A morning the job did
 * not run, or mail switched on mid-June, still reaches the member, once (the
 * key below). Past the window it is not sent: by then the member has had the
 * year's first month without it and the due reminder will name the rule.
 */
export const REACCREDITATION_HEADS_UP_DAYS = 30;

/** The instant the heads-up window closes for the round year ending in
 *  `year`: its first day plus `REACCREDITATION_HEADS_UP_DAYS`. Counted down to
 *  with `dueOffset([REACCREDITATION_HEADS_UP_DAYS], …)`, which is due on every
 *  day of the window and on none either side of it. */
export function reaccreditationHeadsUpCloseMs(year: number, round: UkcpRound): number {
  return Date.parse(`${roundYearDays(year, round).first}T00:00:00Z`) + REACCREDITATION_HEADS_UP_DAYS * DAY_MS;
}

// Idempotency keys = member_communications.kind. Embedding the window and the
// period makes each reminder a distinct, once-only row per member; next year's
// renewal (a different period) gets fresh keys. The registration key names the
// round year and not the round: a registrant is in one round, so the year alone
// is theirs, and the June round's stored keys keep counting.
export const membershipReminderKind = (renewalType: "auto" | "manual", offset: number, periodYear: number): string =>
  `renewal:membership:${renewalType}:T-${offset}:${periodYear}`;

export const registrationReminderKind = (offset: number, year: number): string =>
  `renewal:registration:T-${offset}:${year}`;

/** The heads-up's key names the year the five-year re-accreditation covers:
 *  one per member per five-year year. */
export const reaccreditationHeadsUpKind = (year: number): string => `renewal:reaccreditation-heads-up:${year}`;

/**
 * The once-only key for an unbillable membership's annual check.
 *
 * 🛑 THE CYCLE'S OWN DATE, NOT A YEAR — and it is `toCycleKey(cycleEnd)`, the
 * very string `member_renewal_checks.cycle_end` stores. The email and the row
 * the member's answer lands in therefore name the same cycle in the same words,
 * so an operator holding either can find the other, and the two cannot drift
 * apart because there is one function.
 *
 * A year would very nearly work and would be worse in one real case: an
 * anniversary of 29 February, which `lifeCycleEnd` rolls forward to 1 March in a
 * common year. The cycle a member is actually asked about then moves between
 * 02-29 and 03-01 from year to year, and the date key records which one was
 * used while a year key would quietly flatten them.
 */
export const annualCheckReminderKind = (offset: number, cycleKey: string): string =>
  `renewal:annual-check:T-${offset}:${cycleKey}`;

/**
 * The once-only key for the expiring-card notice.
 *
 * 🛑 KEYED ON THE CARD'S OWN EXPIRY, NOT ON THE YEAR THE EMAIL IS SENT. A member
 * who replaces a card expiring 10/2027 with one expiring 09/2030 gets a fresh
 * key three years later, and nothing in between — which is the behaviour wanted
 * from both ends. A key carrying only the send year would say "already told
 * them" for the rest of that year and then tell them again in January about a
 * card that no longer exists.
 */
export const cardExpiryReminderKind = (offset: number, expYear: number, expMonth: number): string =>
  `card-expiry:T-${offset}:${expYear}-${String(expMonth).padStart(2, "0")}`;
