// The audit verbs `accreditation.`, `donation.`, `equality.`, `gift_aid.`, `membership.`, `payment.` (lib/audit-actions.ts): each verb, its label and
// its Activity kind. Client-safe.

import type { AuditKind } from "../audit-actions.js";

export const MEMBERSHIP_AUDIT_ACTIONS = [
  /** The nightly lapse sweep marked a membership lapsed — written by the job,
   *  with no actor, so a status change never appears without a record of what
   *  changed it. */
  "membership.lapsed",
  /** Stripe confirmed a paid renewal while the lapse sweep was ending the membership. */
  "membership.lapse_payment_confirmed",
  /** A Stripe payment tried to make a membership active on an ARCHIVED record
   *  and was refused. Written by the webhook with no actor, like
   *  `membership.lapsed`. It needs a human: reinstating is a filing decision no
   *  webhook should make. */
  "membership.archived_payment",
  "membership.missing_member_payment",
  /** A membership ended and Harbour ended the Stripe mandate with it
   *  (services/stripe.ts → `cancelMandates`): archiving a record, any
   *  activation that replaces an older subscription, and a second subscription
   *  paying for a membership already paid for (`second_payment`, refunded).
   *
   *  A pair, under `payments` rather than `filing`, because a subscription nobody
   *  cancelled goes on charging somebody no longer entitled to be charged. The
   *  second verb says it could NOT be cancelled and names the subscription: the
   *  rare entry somebody has to act on. */
  "membership.merge_mandate_queued",
  "membership.merge_mandate_retrying",
  "membership.merge_mandate_protected",
  "membership.old_mandate_cancelled",
  "membership.old_mandate_not_cancelled",
  /** Erasing a person ended their Stripe subscriptions and deleted their Stripe
   *  customers (services/member-erase.ts), written at that moment so a later
   *  refusal cannot leave an irreversible step unrecorded. Names what failed
   *  too, when Stripe refused. */
  "membership.erase_stripe",
  /** An erasure is about to end a person's Stripe side: holds the invoices
   *  Harbour already has, until the scan completes. */
  "membership.erase_scan_started",
  /** Ending Stripe for an erasure found a payment not recorded, or one for a
   *  period still running: the subscription is cancelled, the erase refused,
   *  and the office checks the named invoices. */
  "membership.erase_refund_owed",
  /** A migrated member added a card through hosted Checkout, and the membership
   *  they hold renews itself from the renewal date they already had
   *  (services/stripe.ts → `start_autorenewal`).
   *
   *  🛑 A pair, like the mandate verbs. The second means the card was saved and
   *  nothing will collect on it (the tier has no Stripe Price, or the renewal
   *  date has passed): the member has done everything asked and will still
   *  lapse, so somebody has to act. Written by the webhook, so no actor. */
  "membership.autorenewal_started",
  "membership.autorenewal_not_started",
  /** A renewal Stripe attempted off-session is waiting for the member to
   *  authenticate it with their bank: 3D Secure
   *  (`invoice.payment_action_required`, services/stripe.ts).
   *
   *  🛑 The only record the office gets: no money moved, so there is no
   *  `contributions` row, and the membership still reads Active. Written by the
   *  webhook, so no actor. Staff cannot act on it (only the member can
   *  authenticate their card); it is here to be findable. */
  "membership.renewal_needs_confirmation",
  /** Somebody pressed Join or Renew now and Stripe refused to create a Checkout
   *  Session: an outage, a rate limit, or an unknown Price id (`startJoin`,
   *  services/membership.ts).
   *
   *  🛑 The only trace the attempt leaves: a join that cannot start payment writes
   *  no member, credential or membership row, and a Session never created is not
   *  in Stripe's Dashboard either. A run of them answers "is joining broken?".
   *
   *  No actor on a public join, the member on a renewal. `subject_id` is null for
   *  a first-time joiner; the tier name is the subject label. */
  "membership.join_payment_unavailable",
  /** A payment arrived on a subscription that does not fund this member's
   *  membership: the backstop in `applySettlement` behind the cancellations
   *  above.
   *
   *  🛑 In a healthy system this never appears; its presence means a subscription
   *  is charging somebody for a membership it is not paying for. Its own verb so
   *  it does not sit among routine housekeeping. */
  "membership.superseded_mandate_payment",
  // People → Membership tiers (docs/membership-tiers.md). Audited because this
  // is the price the whole Society is quoted, and the log is the only place that
  // can answer "what did UK membership cost before".
  "membership.tier_created",
  "membership.tier_updated",
  /** A key changed a tier's fee, which saved, and Stripe refused to make or
   *  use its price. No longer written: the change_tier_fee tool is retired
   *  (docs/removed-features.md); kept so the Activity log shows the rows it
   *  wrote. */
  "membership.tier_stripe_sync_failed",
  "membership.tiers_reordered",
  // Retiring an empty tier and bringing it back. Some entries' detail also lists
  // members moved off the tier.
  "membership.tier_archived",
  "membership.tier_restored",
  // Subscriptions moved onto their tier's current Stripe Price by
  // `bun run stripe:reprice`; the detail lists the subscription ids.
  "membership.tier_price_moved",
  /** A student who has finished training moved to their new tier at their own
   *  answer, and Stripe refused to move the subscription onto that tier's
   *  price (services/membership.ts, `applyStudentTierMove`). The subscription
   *  goes on charging the old fee until somebody moves it: the detail names it.
   *  Written with the member as actor. */
  "membership.tier_price_not_moved",
  // A free first year, approved by the membership secretary. Its own verb, not
  // `member.tier_changed`: nothing moved tier, a pending application became a
  // membership, and the entry carries what the applicant claimed, which is what
  // was judged.
  "membership.free_year_approved",
  // The pending row stays, stamped with the refusal and the office's words, so
  // the applicant stays in People (services/free-year.ts, `declineFreeYear`).
  // Approving clears those stamps; this entry is what survives that.
  "membership.free_year_declined",
  "accreditation.renewal_queried",
  "payment.held_refund_requested",
  "payment.refunded",
  // A refund Stripe did not make, and one staff settled by hand
  // (services/refund-settle.ts), which moves no money.
  "payment.refund_failed",
  "payment.refund_excess",
  "payment.refund_settled",
  /** A signed Stripe payment that charged something other than what the row it
   *  names was owed (or a tier's price), refused and left unsettled for the
   *  office to reconcile in Stripe (services/stripe-settlement-amount.ts). */
  "payment.amount_mismatch",
  // A Gift Aid claim recorded as filed with HMRC, and one removed because it was
  // recorded by mistake (services/gift-aid.ts). The removal's entry keeps what
  // the claim said, since the claim itself is gone.
  "gift_aid.claim_filed",
  "gift_aid.claim_removed",
  /** A gift that reached the till and no further: Stripe would not open a
   *  Checkout Session, so the `pending` contribution and any Gift Aid declaration
   *  on it were deleted (`releaseUnpaidDonation`). Nobody was charged.
   *
   *  The only record a released gift leaves, as with the booking verb above.
   *  Names the fund and the amount, never the donor. */
  "donation.payment_unavailable",
  // UKCP renewals an API key approved together, once its owner allowed it
  // (the approve_ukcp_renewals tool). Each renewal's own review row says who
  // decided it; this says it was a key, and which renewals.
  "accreditation.renewals_approved",
  // A UKCP renewal's own items changed through an API key (the
  // ukcp_renewal_items tool): its fee recorded as paid by other means, a
  // Registration Officer's note added or deleted, a supervisor asked to
  // confirm. The detail names the renewal, never a note's words.
  "accreditation.fee_recorded",
  "accreditation.admin_item_added",
  "accreditation.admin_item_deleted",
  "accreditation.supervisor_asked",
  /** The UKCP renewals switch changed (Settings): on, testers only or off, and
   *  who the testers are. Site-wide, so no subject. */
  "accreditation.renewals_switch_changed",
  // The equality monitoring survey's switch in Settings. Turning it on starts
  // the collection of special-category data, which the trustees must have
  // signed off first; the trail says when that happened and who did it.
  "equality.survey_turned_on",
  "equality.survey_turned_off",
] as const;
type MembershipAuditAction = (typeof MEMBERSHIP_AUDIT_ACTIONS)[number];

export const MEMBERSHIP_AUDIT_LABELS: Record<MembershipAuditAction, string> = {
  "membership.lapsed": "Membership lapsed",
  "membership.lapse_payment_confirmed": "Stripe confirmed payment after the lapse check",
  // Says what happened and what it needs, because it is the rare entry somebody
  // has to ACT on: the payment is real and the record is filed away.
  "membership.archived_payment": "Payment on an archived record — needs review",
  "membership.missing_member_payment": "Payment without a member record — needs review",
  // Names the SUBSCRIPTION, not the person: the two labels differ only in what
  // the reader must do. The second reads as an instruction because it needs a
  // human, and missing it leaves a member charged twice.
  "membership.merge_mandate_queued": "Old subscription queued for cancellation after merge",
  "membership.merge_mandate_retrying": "Old subscription cancellation failed — automatic retry pending",
  "membership.merge_mandate_protected": "Old subscription still belongs to a current membership — left alone",
  "membership.old_mandate_cancelled": "Old subscription cancelled",
  "membership.old_mandate_not_cancelled": "Old subscription still live — cancel it in Stripe",
  "membership.erase_stripe": "Stripe subscriptions and customer ended for an erasure",
  "membership.erase_refund_owed": "Payment found while erasing, subscription cancelled: check it in Stripe and refund if owed",
  "membership.erase_scan_started": "Started ending their Stripe payments for an erasure",
  // Same shape as the pair above it, and for the same reason: the two differ
  // only in what the reader must do, and the label is all they see in the list.
  "membership.autorenewal_started": "Card added — membership now renews itself",
  "membership.autorenewal_not_started": "Card added but nothing will collect it — needs review",
  // Says whose move it is, because the office's first question is whether this
  // is theirs to fix. It is not: only the member can answer their bank.
  "membership.renewal_needs_confirmation": "Renewal waiting on the member's bank confirmation",
  "membership.join_payment_unavailable": "Payment could not be started — Stripe refused",
  // Reads as the alarm it is. "Superseded" is the word the code uses, but the
  // office does not have that vocabulary, so the label says what happened in
  // the terms somebody chasing a member's money would use.
  "membership.superseded_mandate_payment": "Charged by a subscription that is not their membership",
  // The tier's own name is the subject beside each of these, so the verb says
  // what happened to it and no more. The reorder has no single subject — it
  // carries the whole order, the way the menu verb does.
  "membership.tier_created": "Added a membership tier",
  "membership.tier_updated": "Changed a membership tier",
  "membership.tier_stripe_sync_failed": "Stripe refused a membership tier's new price",
  "membership.tiers_reordered": "Reordered the membership tiers",
  // Never "deleted" or "removed": every row that named the tier is still there.
  "membership.tier_archived": "Archived a membership tier",
  "membership.tier_restored": "Brought a membership tier back",
  "membership.tier_price_moved": "Moved subscribers onto the tier's current price",
  "membership.tier_price_not_moved": "Stripe refused a member's new tier price",
  "membership.free_year_approved": "Approved a free first year",
  "membership.free_year_declined": "Declined a free first year",
  "accreditation.renewal_queried": "Queried a UKCP renewal",
  "payment.held_refund_requested": "Requested a refund for a held payment",
  "payment.refunded": "Payment refunded",
  "payment.refund_failed": "Refund not made",
  "payment.refund_excess": "Stripe refunded more than was left",
  "payment.refund_settled": "Marked a refund as settled",
  "payment.amount_mismatch": "Stripe payment did not match what was owed, not settled: needs review",
  "gift_aid.claim_filed": "Recorded a Gift Aid claim as filed",
  "gift_aid.claim_removed": "Removed a Gift Aid claim",
  // Says what happened to the gift as well as to the payment, for the reason
  // the booking's label does: "Stripe refused" alone leaves the office looking
  // for a donation to chase, and there is none.
  "donation.payment_unavailable": "Donation released — Stripe would not start the payment",
  "accreditation.renewals_approved": "Approved UKCP renewals",
  "accreditation.fee_recorded": "Recorded a UKCP renewal fee as paid",
  "accreditation.admin_item_added": "Added a note to a UKCP renewal",
  "accreditation.admin_item_deleted": "Deleted a note from a UKCP renewal",
  "accreditation.supervisor_asked": "Asked a supervisor to confirm",
  "accreditation.renewals_switch_changed": "Changed the UKCP renewals setting",
  "equality.survey_turned_on": "Membership survey turned on",
  "equality.survey_turned_off": "Membership survey turned off",
};

export const MEMBERSHIP_AUDIT_KIND: Record<MembershipAuditAction, AuditKind> = {
  "membership.lapsed": "filing",
  "membership.lapse_payment_confirmed": "filing",
  "membership.archived_payment": "filing",
  "membership.missing_member_payment": "payments",
  // Beside it for the same reason: not the fundraiser's doing, nothing about
  // the fund to review, and the reader who wants it is already filtering for
  // the other two.
  "donation.payment_unavailable": "payments",

  // Written inside `refundContribution` (services/stripe.ts), the chokepoint
  // every refund passes through, so a refund is recorded however it was
  // triggered. That includes per-attendee cancel-and-refund, which the events
  // verbs leave out: it lands here, under Payments, where somebody looking for
  // money goes.
  "payment.held_refund_requested": "payments",
  "payment.refunded": "payments",
  "payment.refund_failed": "payments",
  "payment.refund_excess": "payments",
  "payment.refund_settled": "payments",
  "payment.amount_mismatch": "payments",
  "gift_aid.claim_filed": "payments",
  "gift_aid.claim_removed": "payments",

  // 🛑 `payments`, not `filing`, and not beside `membership.archived_payment`
  // though one rejoin can write both: that one is about a filing state, these
  // about a billing mandate. "Why has this member been charged twice" is asked
  // in Payments.
  "membership.merge_mandate_queued": "payments",
  "membership.merge_mandate_retrying": "payments",
  "membership.merge_mandate_protected": "payments",
  "membership.old_mandate_cancelled": "payments",
  "membership.old_mandate_not_cancelled": "payments",
  "membership.erase_stripe": "payments",
  "membership.erase_refund_owed": "payments",
  "membership.erase_scan_started": "payments",
  "membership.autorenewal_started": "payments",
  "membership.autorenewal_not_started": "payments",
  "membership.renewal_needs_confirmation": "payments",
  "membership.join_payment_unavailable": "payments",
  "membership.superseded_mandate_payment": "payments",
  "membership.tier_created": "payments",
  "membership.tier_updated": "payments",
  "membership.tier_stripe_sync_failed": "payments",
  "membership.tiers_reordered": "payments",
  "membership.tier_archived": "payments",
  "membership.tier_restored": "payments",
  "membership.tier_price_moved": "payments",
  "membership.tier_price_not_moved": "payments",
  // Filed with the member records rather than with payments: no money moves,
  // and the question it answers is "why is this person a member".
  "membership.free_year_approved": "member_records",
  "membership.free_year_declined": "member_records",
  "accreditation.renewals_approved": "member_records",
  "accreditation.renewal_queried": "member_records",
  "accreditation.fee_recorded": "payments",
  "accreditation.admin_item_added": "member_records",
  "accreditation.admin_item_deleted": "member_records",
  "accreditation.supervisor_asked": "member_records",
  "accreditation.renewals_switch_changed": "member_records",
  "equality.survey_turned_on": "member_records",
  "equality.survey_turned_off": "member_records",
};
