// Membership display status — shared by the services (SSR) and the admin React
// bundle so the raw→display mapping and the tag colours never diverge. Pure
// (no DB/env), so both sides can import it.

import { FREE_YEAR_STAGE_LABEL, type FreeYearStage } from "./free-year.js";

// A person's derived status. The first three come from a membership row; the last
// two are people with NO membership (Harbour tracks people, not just members —
// see docs/people-model.md): "Event attendee" once they hold a ticket, else the
// bare "Non-member".
export type MemberStatus = "Active" | "Former member" | "Pending" | "Event attendee" | "Non-member";

/** The statuses that mean the person holds (or held) a membership — i.e. is/was an
 *  Society member, vs a non-member person (attendee / contact). */
export const MEMBERSHIP_STATUSES: readonly MemberStatus[] = ["Active", "Former member", "Pending"];
/** Every display status, including the non-membership ones — used to validate a
 *  status arriving from outside (e.g. a Reports drill-through in the URL). */
export const ALL_MEMBER_STATUSES: readonly MemberStatus[] = ["Active", "Former member", "Pending", "Event attendee", "Non-member"];
export const isMemberStatus = (s: string): s is MemberStatus => (ALL_MEMBER_STATUSES as readonly string[]).includes(s);
export const isMembershipStatus = (s: MemberStatus): boolean => (MEMBERSHIP_STATUSES as readonly string[]).includes(s);

/**
 * The two dates a `cancelled` membership carries, in the shape the tables use.
 * Structural, so a row selected straight out of `memberships` satisfies it.
 */
export type MembershipEndDates = { cancelAt?: Date | null; currentPeriodEnd?: Date | null };

/**
 * 🛑 PAID-THROUGH: THE MEMBERSHIP IS CANCELLED AND NOT YET OVER. Turning off
 * auto-renewal writes `cancelled` the moment the member clicks, with
 * `cancel_at` set to the end of the period already paid for, so `cancelled` is
 * the state of the MANDATE, not of the membership. Somebody who switches
 * renewal off in month two of twelve is a member for ten more months.
 *
 * `cancel_at ?? current_period_end`, matching the SQL half of the rule in
 * services/membership-check.ts (`liveMembership`). Both null is not paid
 * through: guessing in the member's favour would hand out a listing and a
 * paywall on the strength of a missing column.
 *
 * The date-blind forms below are correct on purpose: a caller with no dates
 * gets "Former member" for a cancelled row, and the screens that hold the
 * dates pass them.
 */
export function isPaidThrough(dates: MembershipEndDates | null | undefined, now: Date = new Date()): boolean {
  const end = dates?.cancelAt ?? dates?.currentPeriodEnd ?? null;
  return end != null && end.getTime() > now.getTime();
}

/**
 * IS THIS MEMBERSHIP ROW LIVE RIGHT NOW? The JS half of the definition whose
 * SQL half is `liveMembership(now)` in services/membership-check.ts.
 *
 * 🛑 Use this, not the display LABEL ("Active") or the two clauses spelt out
 * again: that file's chokepoint test bans hand-written copies of the query,
 * and `deriveStatus` works on a loaded row with no query to compose the SQL
 * fragment into.
 *
 * Same two clauses as the SQL: `active`, or `cancelled` and paid through to a
 * date still ahead (turning off auto-renewal does not end a membership).
 * `pending` is a join whose first payment has not landed, and is deliberately
 * not live.
 *
 * NOT the whole "is this person a member?" question: `hasCurrentMembership`
 * also excludes an archived or erased RECORD, which are facts about the person
 * rather than about the membership. A caller holding those checks them too.
 */
export function isLiveMembership(rawStatus: string | null, dates?: MembershipEndDates | null, now: Date = new Date()): boolean {
  if (rawStatus === "active") return true;
  return rawStatus === "cancelled" && isPaidThrough(dates, now);
}

/**
 * Stored membership enum → member-facing display status:
 *   active → "Active"; pending → "Pending"; lapsed | cancelled → "Former member".
 * Pure, so it's unit-tested.
 *
 * `dates` is optional and only consulted for a `cancelled` row: with them, a
 * membership paid through to a future date reads "Active", because that is what
 * the person is. See `isPaidThrough`.
 *
 * 🛑 NO MEMBERSHIP IS "Non-member", NEVER "Former member": somebody who never
 * joined (an event booker, a subscriber) was never a member. When the caller
 * knows about tickets, `derivePersonStatus` below says more.
 */
export function deriveStatus(rawStatus: string | null, dates?: MembershipEndDates | null, now: Date = new Date()): MemberStatus {
  if (rawStatus == null) return "Non-member";
  if (rawStatus === "pending") return "Pending";
  if (isLiveMembership(rawStatus, dates, now)) return "Active";
  return "Former member"; // lapsed | cancelled-and-over
}

/**
 * How a membership ENDED: `Lapsed`, `Cancelled`, or blank while it has not.
 *
 * 🛑 This is a SECOND FACT, not a second spelling of Status. `deriveStatus`
 * collapses lapsed and cancelled into "Former member" because that is what the
 * person IS; how they got there is written by two code paths
 * (`lapse-memberships.ts` writes `lapsed` when a membership expires unrenewed,
 * `stripe.ts` writes `cancelled` when someone actively cancels).
 *
 * It lives here, next to `deriveStatus`, because the exports need it and a
 * hand-copied label map lets two CSVs disagree (tests/integration/export-vocabulary).
 *
 * 🛑 Blank includes paid-through: given the dates, a `cancelled` membership
 * running to a future date has not ended, so Ended is blank rather than
 * "Cancelled" beside Status "Active". The member record shows auto-renewal as
 * off; "Cancelled" appears the day the membership ends.
 */
export function deriveEnded(rawStatus: string | null, dates?: MembershipEndDates | null, now: Date = new Date()): string {
  if (rawStatus === "lapsed") return "Lapsed";
  if (rawStatus === "cancelled") return isPaidThrough(dates, now) ? "" : "Cancelled";
  return "";
}

/**
 * A person's status from their relationships: their membership status if any, else
 * "Event attendee" (holds a ticket) or "Non-member". This is the honest label for
 * the person table — a no-membership person is NOT a "Former member".
 */
export function derivePersonStatus(input: { membershipStatus: string | null; hasTicket: boolean } & MembershipEndDates, now: Date = new Date()): MemberStatus {
  if (input.membershipStatus) return deriveStatus(input.membershipStatus, input, now);
  return input.hasTicket ? "Event attendee" : "Non-member";
}

/**
 * The membership enum AS STORED (`membership_status`, db/schema/members.ts),
 * in the order a membership moves through it. The one list, so every screen
 * shows the same order and labels.
 */
export const STORED_MEMBERSHIP_STATUSES = ["pending", "active", "lapsed", "cancelled"] as const;
export type StoredMembershipStatus = (typeof STORED_MEMBERSHIP_STATUSES)[number];

/**
 * Stored value → the words staff read. THE ONLY PLACE THE STORED ENUM IS PUT
 * INTO ENGLISH.
 *
 * 🛑 `lapsed` begins "Former member" so a control never offers a bare "Lapsed"
 * beside a record tagged "Former member": two words for one idea. The
 * qualifier carries HOW it ended, which the CSVs give its own "Ended" column
 * (tests/integration/export-vocabulary).
 *
 * `cancelled` is the state of the MANDATE, not the membership (see
 * `isPaidThrough`), and a cancelled row can belong to a current member for
 * months, so its label names the mandate: "Auto-renewal off", true of every row
 * it matches. What the person IS comes from `deriveStatus` with the dates,
 * never from this map.
 */
export const STORED_STATUS_LABEL: Record<StoredMembershipStatus, string> = {
  pending: "Pending",
  active: "Active",
  lapsed: "Former member (lapsed)",
  cancelled: "Auto-renewal off",
};

/**
 * WILL STRIPE CHARGE THIS MEMBERSHIP AGAIN? A subscription renews it and
 * nobody has asked Stripe to stop (`cancel_at` unset): the same three facts the
 * account page and a merge read as "auto-renews", on a row still running.
 *
 * 🛑 WHILE IT DOES, ENDING THE MEMBERSHIP IS STRIPE'S TO DO, NOT THE PICKER'S.
 * The record's status picker writes the row and calls nobody, so "Auto-renewal
 * off" or "Former member (lapsed)" on a row like this left Stripe charging, and
 * the next paid invoice set it back to Active with a new year and a receipt.
 * The record offers neither (`STRIPE_ENDS_STATUSES`) and `updateMember`
 * refuses both, pointing to the record's Turn off auto-renewal
 * (`STATUS_FOLLOWS_STRIPE`, `turnOffAutoRenewalForMember`), which tells Stripe
 * to cancel at period end, as the member's own switch does.
 *
 * Only `active` and `pending`: a `cancelled` or `lapsed` row has already ended
 * its mandate, or will at the end of the period, and a Stripe-side cancel can
 * leave `cancel_at` unset on one, so the three facts would misread it.
 */
export function stripeCollects(row: { status: string | null; renewalType: string | null; stripeSubscriptionId: string | null; cancelAt: Date | null }): boolean {
  return (row.status === "active" || row.status === "pending") && row.renewalType === "auto" && row.stripeSubscriptionId != null && row.cancelAt == null;
}

/** The statuses that end a membership, which only Stripe may set on one it is
 *  still charging (`stripeCollects`). */
export const STRIPE_ENDS_STATUSES: readonly StoredMembershipStatus[] = ["lapsed", "cancelled"];

/** The refusal when a save names one of `STRIPE_ENDS_STATUSES` on such a
 *  membership anyway. Names the record's action by its button's words: the
 *  picker's edit form carries that button where the two options would be. */
export const STATUS_FOLLOWS_STRIPE = "Renews by card. To end it, use Turn off auto-renewal.";

/**
 * Why the office turned a member's auto-renewal off for them (the record's
 * Turn off auto-renewal; `turnOffAutoRenewalForMember`). Recorded in Activity.
 */
export const AUTO_RENEWAL_OFF_REASONS = [
  { value: "member_asked", label: "The member asked us" },
  { value: "bereavement", label: "Bereavement" },
  { value: "office_correction", label: "Correcting an office mistake" },
] as const;
export type AutoRenewalOffReason = (typeof AUTO_RENEWAL_OFF_REASONS)[number]["value"];

export const isAutoRenewalOffReason = (v: unknown): v is AutoRenewalOffReason => AUTO_RENEWAL_OFF_REASONS.some((r) => r.value === v);

export const autoRenewalOffReasonLabel = (v: AutoRenewalOffReason): string => AUTO_RENEWAL_OFF_REASONS.find((r) => r.value === v)!.label;

/** Whether the dialog's Email the member box starts ticked for this reason
 *  (`membership-autorenewal-off`). Unticked for a bereavement, where the office
 *  may write to the family itself; staff can tick it. */
export const autoRenewalOffEmailDefault = (v: AutoRenewalOffReason): boolean => v !== "bereavement";

/** The dialog's error when live Stripe refuses the change. Nothing is written
 *  then, so the membership still renews and the dialog stays open. */
export const AUTO_RENEWAL_OFF_REFUSED = "Stripe refused, so auto-renewal is still on. Try again later.";

/**
 * The words on a person's status tag: "Pending", except where "Pending" is the
 * wrong word.
 *
 * 🛑 ONE TERM FOR ONE STATE. A free-year application reads as its stage
 * ("Awaiting approval") in the People facet that filters for it, so the row,
 * the record and the applicant's account card must say the same, or the queue
 * has two names.
 *
 * 🛑 Only the LABEL moves, never the token. `MemberStatus` is a FILTER value
 * (what `?status=Pending` carries and a saved view stores), so renaming the
 * union member would empty every saved view that names it, the failure
 * `LEGACY_TIER_CODE_SLUG` in lib/people-filter.ts exists to repair. The
 * application's stage is a narrower fact with its own facet
 * (`FREE_YEAR_WAITS`); this is the one place the two are put into English
 * together.
 *
 * A pending row with NO application is still "Pending": a join whose first
 * payment has not landed, a different wait with a different fix.
 */
export function memberStatusLabel(status: MemberStatus, freeYearStage: FreeYearStage | string | null | undefined): string {
  if (status !== "Pending" || freeYearStage == null) return status;
  return FREE_YEAR_STAGE_LABEL[freeYearStage as FreeYearStage] ?? status;
}

// Display status → tag colour. Non-membership statuses are NEUTRAL (plain `tag`).
export const MEMBER_STATUS_TAG: Record<MemberStatus, string> = {
  Active: "tag-good",
  Pending: "tag-warn",
  "Former member": "tag",
  "Event attendee": "tag",
  "Non-member": "tag",
};
