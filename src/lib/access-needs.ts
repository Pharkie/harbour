// Access and communication needs — the one place that decides which answer a
// screen shows.
//
// Pure and client-safe (CLAUDE.md, shared vocabulary): the admin attendee list,
// the public booking panel and the services all read the same rules, so the
// text in the row and the value the venue is emailed cannot drift apart.
//
// TWO PLACES HOLD A NEED, and that is deliberate (§85):
//
//  · A MEMBER'S OWN RECORD. Theirs, the same at every event, and they own it —
//    the attendee list reads it and never edits it, because a copy edited per
//    event would drift from the record (§84).
//  · THE BOOKING. A non-member has no record; nor does the wheelchair user who
//    is somebody's guest. `event_tickets.access_needs` holds that answer.
//
// The record wins where a member has one. Otherwise the same person tells the
// Society twice and the venue gets the older answer.

/**
 * Which need to show for one attendee.
 *
 * `fromRecord` is `members.access_needs` and `fromBooking` is
 * `event_tickets.access_needs`. The RECORD WINS: a member who has told the
 * Society once should not have the older answer reach the venue because they
 * typed something different when booking a year ago.
 *
 * 🛑 The attendee list READS this and must never write either column: a
 * per-event copy of a need drifts from the record, and then two screens
 * disagree about what somebody requires to get through the door (§84).
 */
export function resolveAccessNeeds(input: { fromRecord?: string | null; fromBooking?: string | null }): string | null {
  const record = input.fromRecord?.trim();
  if (record) return record;
  const booking = input.fromBooking?.trim();
  return booking || null;
}

/** The longest need the booking form will store. A column width is not a limit
 *  on what somebody may tell us, and the row shows all of it (§94). */
export const ACCESS_NEEDS_MAX = 2000;

/**
 * 🛑 NEVER DERIVE A DISPLAY VALUE FROM FREE TEXT (§94). `access_needs` is free
 * text (§82, §88), and classifying it needs a taxonomy (which §88 decided
 * against) or a guess: a guess drops needs, invents categories nobody chose,
 * and puts a sentence no member wrote in front of a venue, about a disability.
 *
 * Count it, filter on whether it is empty, or show it verbatim. Nothing else.
 */
