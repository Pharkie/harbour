import { ticketAttended } from "./event-attendance.js";
import { EVENT_PERSON_ROLE_LABEL, isEventPersonRole, type EventPersonRole } from "./event-people.js";

/**
 * What one person has done with the Society around one event: spoken at it, hosted
 * it, organised it, attended it, or held a place they never used.
 *
 * 🛑 THIS IS A VOCABULARY, NOT A SECOND LIST. On the admin record these are the
 * Events rows of the one history ledger, and this module puts the words on
 * them. Client-safe so a public profile can read this list rather than copy it.
 *
 * 🛑 THE ROLE WORDS ARE NOT REPEATED HERE. `speaker` and `host` come from
 * `event-people.ts`, where the event editor, the public event page and the
 * record already read them: one list of roles.
 */
export const MEMBER_EVENT_ACTIVITY_KINDS = ["speaker", "host", "organised", "attended", "booked", "cancelled"] as const;

export type MemberEventActivityKind = (typeof MEMBER_EVENT_ACTIVITY_KINDS)[number];

/** The four this file owns. The other two are roles, and roles are owned by
 *  `event-people.ts`. */
const TICKET_LABEL: Record<Exclude<MemberEventActivityKind, EventPersonRole>, string> = {
  organised: "organised",
  attended: "attended",
  booked: "booked",
  // 🛑 NOT "cancelled" ON ITS OWN. Beside an event title that reads as the EVENT
  // having been called off, which is a different fact and one the office acts on
  // differently. What was cancelled is the booking.
  cancelled: "booking cancelled",
};

/** Lower case, because it follows a "·" after the event's own title. */
export function memberEventActivityLabel(kind: MemberEventActivityKind): string {
  return isEventPersonRole(kind) ? EVENT_PERSON_ROLE_LABEL[kind].toLowerCase() : TICKET_LABEL[kind];
}

/** Where the record sends you when you open one of these rows: the staff app's
 *  path. A public profile would build its own from the event's slug. */
export const adminEventHref = (eventId: string) => `/admin/events/${eventId}`;

/** One row as the database hands it over: the three sources in one shape, so a
 *  single query can carry all of them. `source` says which arm it came from. */
export type MemberEventActivityRow = {
  /** The link's own id — the `event_people` row, the ticket, or the event when
   *  the event itself is the fact. Unique per row, so the ledger's React key is
   *  stable across a reload. */
  refId: string;
  eventId: string;
  title: string;
  startsAt: Date;
  /** The event's end, where it has one: attendance is not presumed until the
   *  event is over, and "over" is its END (lib/event-attendance.ts). */
  endsAt: Date | null;
  source: "role" | "ticket" | "organiser";
  /** The `event_people` role, or "" on the other two arms. */
  role: string;
  attended: boolean;
  /** Zoom's record decides this event's attendance (lib/event-attendance.ts). */
  zoomConnected?: boolean;
  attendedAt: Date | null;
  bookedAt: Date | null;
  cancelledAt: Date | null;
};

export type MemberEventActivity = {
  refId: string;
  eventId: string;
  title: string;
  kind: MemberEventActivityKind;
  /** The day the thing happened (see `decide`), and therefore what orders the
   *  list. */
  at: Date;
  /** "Society Annual Conference 2026 · speaker" */
  detail: string;
};

/**
 * Turn the raw rows into what a page shows, newest first.
 *
 * 🛑 ATTENDED MEANS WHAT THE EVENT'S REGISTER SAYS IT MEANS, by calling the
 * same function (`ticketAttended`, lib/event-attendance.ts). The stored flag is
 * only half the rule: a place nobody marked counts as attended once the event
 * has ended, and the column is brought into line only when somebody opens that
 * event's CPD certificates, so the column alone disagrees with the Attendees
 * tab. A staff tick counts whenever it was made, as on the register; a place
 * still ahead and unticked is "booked".
 *
 * 🛑 A CANCELLED BOOKING IS NEITHER BOOKED NOR ATTENDED. The row stays (the
 * booking really happened, and this ledger is where the office answers "was
 * she there?") but it says what became of it.
 *
 * Pure, and takes its clock, so the boundary above can be tested rather than
 * waited for.
 */
export function assembleMemberEventActivity(rows: MemberEventActivityRow[], now: Date = new Date()): MemberEventActivity[] {
  const out = rows.map((r) => {
    const { kind, at } = decide(r, now);
    return { refId: r.refId, eventId: r.eventId, title: r.title, kind, at, detail: `${r.title} · ${memberEventActivityLabel(kind)}` };
  });
  // Newest first, and `refId` breaks a tie so two facts about one event on one
  // day come back in the same order every time rather than the planner's.
  return out.sort((a, b) => b.at.getTime() - a.at.getTime() || a.refId.localeCompare(b.refId));
}

/**
 * 🛑 EVERY ROW IS DATED BY THE DAY THE THING HAPPENED. Spoke, hosted,
 * organised, attended: the event's date. Booked: the day the member booked.
 * Cancelled: the day they cancelled.
 *
 * 🛑 NOT `attended_at` FOR ATTENDANCE. That column is the day somebody made the
 * DECISION, not the day the member was in the room: a staff tick a week later,
 * or, for a place nobody marked, whichever day somebody first opened the
 * event's CPD certificates (`materializeAttendanceDefaults` stamps that day on
 * every undecided place). `ticketAttended` decides WHETHER; the event decides
 * WHEN.
 */
function decide(r: MemberEventActivityRow, now: Date): { kind: MemberEventActivityKind; at: Date } {
  if (r.source === "role") return { kind: isEventPersonRole(r.role) ? r.role : "speaker", at: r.startsAt };
  if (r.source === "organiser") return { kind: "organised", at: r.startsAt };
  if (r.cancelledAt) return { kind: "cancelled", at: r.cancelledAt };
  if (ticketAttended(r, r, now)) return { kind: "attended", at: r.startsAt };
  // Falling back to the event's own date keeps a row with no booking timestamp
  // somewhere sensible rather than at the epoch.
  return { kind: "booked", at: r.bookedAt ?? r.startsAt };
}
