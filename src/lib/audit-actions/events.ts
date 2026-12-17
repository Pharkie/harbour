// The audit verbs `event.` (lib/audit-actions.ts): each verb, its label and
// its Activity kind. Client-safe.

import type { AuditKind } from "../audit-actions.js";

export const EVENTS_AUDIT_ACTIONS = [
  /** A conference's call-for-proposals emails (services/conference-calls.ts). */
  "event.call_scheduled",
  "event.call_removed",
  "event.call_rescheduled",
  // Events. A short list on purpose, for the reason given at AUDIT_KINDS below:
  // draft deletion, per-attendee cancel-and-refund, capacity changes and
  // ordinary field edits are deliberately absent, as nobody opens the trail to
  // find them.
  //
  // 🛑 Cancelling an event emails everyone booked, refunds each of them through
  // Stripe and tears down the Zoom meeting, irreversibly, from one button. The
  // entry carries the reason, and how many were notified and refunded, including
  // the refunds that failed: each failure is somebody owed money.
  "event.cancelled",
  // Staff took somebody off the list to be emailed when a place comes up at an
  // event (services/event-waiting-list.ts; the key says waiting list, the label
  // does not). The subject is the PERSON; the event rides in `detail`.
  "event.waiting_list_removed",
  // What the public can see. The pair mirrors website.page_published /
  // page_unpublished and reads the same way: the moment an event started or
  // stopped being on the site and bookable.
  "event.published",
  "event.unpublished",
  // A draft made or changed with an API key (services/agent-drafts.ts). Only
  // a key's: everything an agent writes is audited, while
  // a person's own drafts stay off the trail, as above.
  "event.draft_created",
  "event.draft_changed",
  // A profile photo used as somebody's speaker or host photo, on the organiser's
  // confirmation of the person's permission. The subject is the PERSON; the
  // event it was chosen for rides in `detail`.
  "event.speaker_photo_from_profile",
  // A venue added with an API key (the agent's create_venue): a venue's
  // address shows on every event at it. A person's venue edits stay off the
  // trail, as their drafts do.
  "event.venue_created",
  "event.proposal_privacy_resolved",
  // An API key's triage, audited as everything a key writes is (services/
  // mcp-events.ts): attendance marked, a guest proposal linked to the member
  // whose address it carries, a draft's proposal form changed. The same acts
  // signed in stay off the trail, as drafts do.
  "event.attendance_marked",
  "event.proposal_linked",
  "event.proposal_form_changed",
  // An API key's held changes to a live event (services/agent-events-changes.ts),
  // each run once its owner allowed it: the event's details, booking, people or
  // place on the site changed; one booking cancelled (its refund files
  // payment.refunded too); a note emailed to those booked or to the speakers.
  // The same acts signed in stay off the trail, as drafts do.
  "event.changed",
  "event.booking_cancelled",
  "event.note_sent",
  // Its part 2: an event's reminders changed, proposals accepted or declined
  // (each proposer emailed), a proposer added to the speakers.
  "event.reminders_changed",
  "event.proposals_decided",
  "event.proposal_speaker_added",
  // Phase 3b, each a key's held act once its owner allowed it: a draft
  // deleted (its title the one trace), CPD certificates issued, an event's
  // recordings changed, a proposal deleted (a guest's, by its title, never
  // the proposer; one marked spam files event.proposal_spam_deleted), and
  // the day a call for proposals closes changed (its emails file their own).
  "event.draft_deleted",
  "event.cpd_certificates_issued",
  "event.recordings_changed",
  "event.proposal_deleted",
  "event.proposals_close_changed",
  // Money. Answers "who changed the price, and from what" without the event
  // being opened — and after a price is edited it is the only place the old one
  // still exists.
  "event.ticket_prices_changed",
  // The default tiers for new events. Nothing writes it; kept so older Activity
  // rows still read.
  "event.default_ticket_prices_changed",
  // Whether the committee's free ticket reaches the conference. The trail says
  // which answer was in force when a booking was taken.
  "event.committee_ticket_scope_changed",
  // A proposal deleted from its own view as spam: sends nothing, and takes the
  // answers and files with it, so this line is the only trace. Names the event
  // and the proposal's title, never the proposer.
  "event.proposal_spam_deleted",
  /** A booking that reached the till and no further: Stripe would not open a
   *  Checkout Session, so the seat and its `pending` money were released
   *  (`releaseUnpaidBooking`). Nobody was charged and nobody is on the list.
   *
   *  🛑 The only record the booking leaves, since a released booking is no rows at
   *  all. A run of them answers "is booking broken, and for which event", as
   *  `membership.join_payment_unavailable` does for the join, so it is filed with
   *  it under payments. Names the event and ticket, never the booker. */
  "event.booking_payment_unavailable",
  /** A paid booking whose buyer left Stripe's page without paying: the 30-minute
   *  hold ran out and the places were given back (services/event-seat-hold.ts).
   *  Nobody was charged and nobody is on the list.
   *
   *  🛑 Its own verb, not the one above: that one counts Stripe failing, this one
   *  somebody changing their mind, which happens daily and would drown the outage
   *  signal. Names the event and ticket, never the booker; `via` says whether the
   *  webhook or the daily sweep found it. */
  "event.booking_hold_expired",
  /** A gift added to a free or comped place whose Checkout Session ran out
   *  unpaid: the gift was deleted, the place (which cost nothing) stands
   *  (services/event-seat-hold.ts, `releaseExpiredGift`). Nobody was charged.
   *  Names the event and the amount, never the giver; `via` as above. */
  "event.booking_gift_expired",
  /** A superadmin looked up who wrote a feedback answer given under "Hidden
   *  from organisers" (services/event-feedback.ts). The subject is the person
   *  found; the event rides in `detail`. */
  "event.feedback_writer_found",
] as const;
type EventsAuditAction = (typeof EVENTS_AUDIT_ACTIONS)[number];

export const EVENTS_AUDIT_LABELS: Record<EventsAuditAction, string> = {
  "event.call_scheduled": "Scheduled a call for proposals email",
  "event.call_removed": "Removed a call for proposals email",
  "event.call_rescheduled": "Changed a scheduled call for proposals email",
  "event.cancelled": "Cancelled an event",
  "event.waiting_list_removed": "Stopped emailing someone about a place at an event",
  "event.published": "Published an event",
  "event.unpublished": "Took an event off the site",
  "event.draft_created": "Drafted an event",
  "event.draft_changed": "Changed a draft event",
  "event.speaker_photo_from_profile": "Used a profile photo as a speaker photo",
  "event.venue_created": "Added a venue",
  "event.attendance_marked": "Marked attendance at an event",
  "event.proposal_privacy_resolved": "Confirmed a guest proposal for export and erasure",
  "event.proposal_linked": "Linked a proposal to a member",
  "event.proposal_form_changed": "Changed a call for proposals form",
  "event.changed": "Changed an event on the site",
  "event.booking_cancelled": "Cancelled a booking",
  "event.note_sent": "Emailed the people on an event",
  "event.reminders_changed": "Changed an event's reminders",
  "event.proposals_decided": "Accepted or declined proposals",
  "event.proposal_speaker_added": "Added a proposer to an event's speakers",
  "event.draft_deleted": "Deleted a draft event",
  "event.cpd_certificates_issued": "Issued CPD certificates",
  "event.recordings_changed": "Changed an event's recordings",
  "event.proposal_deleted": "Deleted a proposal",
  "event.proposals_close_changed": "Changed when a call for proposals closes",
  "event.ticket_prices_changed": "Changed an event's ticket prices",
  // Says "for new events" because, with no subject beside it, "Changed the
  // default ticket prices" leaves a reader asking "default for what".
  "event.default_ticket_prices_changed": "Changed the default ticket prices for new events",
  "event.committee_ticket_scope_changed": "Changed which events the committee’s free ticket applies to",
  "event.proposal_spam_deleted": "Deleted a proposal as spam",
  // Says what happened to the place as well as to the payment, because "Stripe
  // refused" alone would leave the office looking for a booking to chase.
  "event.booking_payment_unavailable": "Booking released — Stripe would not start the payment",
  "event.booking_hold_expired": "Booking released: not paid within the hold",
  "event.booking_gift_expired": "Gift on a booking released: not paid",
  "event.feedback_writer_found": "Found who wrote an event feedback answer",
};

export const EVENTS_AUDIT_KIND: Record<EventsAuditAction, AuditKind> = {
  "event.call_scheduled": "events",
  "event.call_removed": "events",
  "event.call_rescheduled": "events",

  "event.cancelled": "events",
  "event.waiting_list_removed": "events",
  "event.published": "events",
  "event.unpublished": "events",
  "event.draft_created": "events",
  "event.draft_changed": "events",
  "event.speaker_photo_from_profile": "events",
  "event.venue_created": "events",
  "event.attendance_marked": "events",
  "event.proposal_privacy_resolved": "events",
  "event.proposal_linked": "events",
  "event.proposal_form_changed": "events",
  "event.changed": "events",
  "event.booking_cancelled": "events",
  "event.note_sent": "events",
  "event.reminders_changed": "events",
  "event.proposals_decided": "events",
  "event.proposal_speaker_added": "events",
  "event.draft_deleted": "events",
  "event.cpd_certificates_issued": "events",
  "event.recordings_changed": "events",
  "event.proposal_deleted": "events",
  "event.proposals_close_changed": "events",
  "event.ticket_prices_changed": "events",
  "event.default_ticket_prices_changed": "events",
  "event.committee_ticket_scope_changed": "events",
  "event.proposal_spam_deleted": "events",
  // 🛑 The one `event.*` verb filed under PAYMENTS. It is not an organiser's
  // doing and there is nothing about the event to review: it is Stripe failing,
  // and the reader who wants it is the one already filtering for
  // `membership.join_payment_unavailable`. See the verb's own note.
  "event.booking_payment_unavailable": "payments",
  // Beside it: money that never arrived, found by the webhook or the sweep, not
  // anything an organiser did.
  "event.booking_hold_expired": "payments",
  // Beside it, for the same reason: a payment that never arrived.
  "event.booking_gift_expired": "payments",
  "event.feedback_writer_found": "events",
};
