/**
 * DID THIS PLACE COUNT AS ATTENDED? One answer, read by every screen that asks.
 *
 * 🛑 THE STORED FLAG IS NOT THE ANSWER ON ITS OWN. `event_tickets.attended` is
 * written in two ways only: a staff tick (which stamps `attended_at`), and
 * `materializeAttendanceDefaults` in services/cpd-certificates.ts, which marks
 * every undecided place attended once the event has passed, and which runs
 * only when somebody opens that event's CPD certificates. Until then a past,
 * never-marked place holds `attended = false, attended_at = null`, and the
 * register (the event's Attendees tab), the member's certificates and the
 * renewal pre-fill all count it as ATTENDED by applying the same default on
 * read. A reader that trusts the column says "booked" beside a register that
 * says "Attended" (PR #707).
 *
 * So the rule is here, pure, and every reader calls it: the register
 * (services/event-attendees.ts), the certificates and their materialiser
 * (services/cpd-certificates.ts), the renewal's CPD pre-fill
 * (services/accreditation.ts) and the member's activity history
 * (lib/member-activity.ts).
 */

type EventWhen = { startsAt: Date; endsAt: Date | null; zoomConnected?: boolean };

/** The event fields `zoomRecordDecides` reads. */
export type ZoomRecordFields = { format: string; onlinePlatform: string | null; zoomMeetingId: string | null; zoomReportReadAt: Date | null };

/** Does Zoom's record decide who attended? Only an ONLINE event, still set to
 *  Zoom, whose Zoom meeting Harbour created, AND whose participant report
 *  Harbour has read. Until the report is read, and for in-person, hybrid and
 *  online-elsewhere events (a switch to Teams after the start included), the
 *  default-on-pass rule below applies. */
export const zoomRecordDecides = (ev: ZoomRecordFields): boolean => ev.format === "online" && ev.onlinePlatform === "zoom" && !!ev.zoomMeetingId && ev.zoomReportReadAt != null;

/** Has the event finished? Its END where it has one, so a conference is not
 *  "past" on the morning of its first day. Strictly before `now`. */
export const eventHasPassed = (ev: EventWhen, now: Date): boolean => (ev.endsAt ?? ev.startsAt).getTime() < now.getTime();

/** How long an event with no end time stays on sale after it starts. */
export const NO_END_LIVE_MS = 2 * 60 * 60 * 1000;

/** When tickets stop selling: the event's END, or, for one with no end time,
 *  two hours after it starts (most are a talk or a workshop). 🛑 This is the
 *  rule for SALE (bookEvent, the "Past" chip, the public page, the account
 *  page's joining links). CPD uses `eventHasPassed`, which keeps the start for
 *  an event with no end. */
export const eventLiveUntil = (ev: EventWhen): Date => ev.endsAt ?? new Date(ev.startsAt.getTime() + NO_END_LIVE_MS);

/** Is the event over for the purposes of selling a place? A place bought while
 *  it is under way is fine; one after its end is not. */
export const eventSaleOver = (ev: EventWhen, now: Date): boolean => eventLiveUntil(ev).getTime() <= now.getTime();

/**
 * Does this place count as attended right now?
 *
 * - A cancelled place never does. The seat was given back; nobody was in it.
 * - An explicit decision stands, either way: a tick and an untick both carry
 *   `attendedAt`. Zoom's report is written as a tick on a place nobody has
 *   decided (services/event-zoom.ts), never over a staff decision.
 * - ONLINE EVENT WITH HARBOUR'S ZOOM MEETING (`ev.zoomConnected`): nothing else
 *   counts. A place nobody ticked and Zoom did not see is NOT attended, however
 *   long ago the event ended.
 * - Any other event: an undecided place counts as attended once the event has
 *   passed, the stored default applied on read so that merely looking writes
 *   nothing.
 */
export const ticketAttended = (t: { attended: boolean; attendedAt: Date | null; cancelledAt: Date | null }, ev: EventWhen, now: Date): boolean =>
  !t.cancelledAt && (t.attended || (!ev.zoomConnected && t.attendedAt == null && eventHasPassed(ev, now)));

/**
 * WHOSE PLACE IS THIS? One answer, for every reader that turns places into a
 * person: the register (services/event-attendees.ts), the certificates
 * (services/cpd-certificates.ts) and the renewal's CPD pre-fill
 * (services/accreditation.ts).
 *
 * 🛑 `member_id` IS THE PERSON IN THE PLACE. A booking takes one place, the
 * booker's; an older booking of several has each named guest on their own
 * record, so a guest's place is the guest's attendance, certificate and CPD,
 * never the booker's. A guest nobody named has no person (migration
 * 20260928T153340).
 *
 * So a place with no person is nobody's: it certificates nobody and counts
 * toward nobody's CPD, and staff see it by the name typed for it.
 */
export const isOwnSeat = (t: { memberId: string | null }): boolean => t.memberId != null;

/** A row of the attendee list, as far as certificates are concerned. */
type CertSeat = { memberId: string | null; ownSeat: boolean; attended: boolean; cancelledAt: string | null; certificateIssued: boolean };

/** Owed a CPD certificate: a person's own place, attended, not cancelled, and
 *  nothing issued yet. The "Certificates due" count, its chip and the issuing
 *  dialog all ask this. */
export const certificateOwed = (a: CertSeat): boolean => a.ownSeat && a.attended && !a.cancelledAt && !a.certificateIssued;

/**
 * Who the issuing dialog certificates, and how many attended places it cannot.
 *
 * A certificate is per PERSON, not per seat: `due` holds one row per member
 * owed one. `uncertifiable` counts the other places that were attended, a
 * guest's or a seat with no record, which have no record to carry a number.
 */
export function certificatePool<T extends CertSeat>(rows: readonly T[]): { due: T[]; uncertifiable: number } {
  const due = new Map<string, T>();
  let uncertifiable = 0;
  for (const a of rows) {
    if (a.cancelledAt || !a.attended) continue;
    if (!a.ownSeat) uncertifiable += 1;
    else if (a.memberId && certificateOwed(a) && !due.has(a.memberId)) due.set(a.memberId, a);
  }
  return { due: [...due.values()], uncertifiable };
}
