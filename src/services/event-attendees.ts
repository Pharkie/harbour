import { and, eq, inArray, isNull } from "drizzle-orm";

import { forKey } from "../lib/api-key-grants.js";
import { db } from "../db/client.js";
import { resolveAccessNeeds } from "../lib/access-needs.js";
import { ATTENDEE_EXPORT_COLUMNS, attendeeExportFilename, cateringExportFilename } from "../lib/event-attendee-export.js";
import { isReducedRate, TICKET_AUDIENCE_LABEL, ticketAudience, type TicketAudience } from "../lib/ticket-audience.js";
import { CATERING_KIND_LABEL, eventAsksDietary, type CateringRow } from "../lib/dietary.js";
import { certificateOwed, eventHasPassed, isOwnSeat, ticketAttended, zoomRecordDecides } from "../lib/event-attendance.js";
import { nameOf } from "../lib/member-name.js";
import { eventDays } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import { isoDate, money, oneLine, plain, yesNo } from "../lib/export-format.js";
import { cpdCertificateNumbers, eventPeople, eventTicketTypes, eventTickets, events, members } from "../db/schema/index.js";
import { recordAudit } from "./audit.js";
import { ServiceError, type Actor } from "./authz.js";
import { assertEventAccess, assertTicketAccess } from "./event-access.js";
import type { ProgrammeAttendee } from "./cpd-certificates.js";
import { ticketTypeOf } from "./event-ticket-type.js";
import { toCsv, type ExportResult } from "./exports.js";
import { currentMemberIds } from "./membership-check.js";

// ONE EVENT'S BOOKINGS (design §84). The events admin lists events; this lists
// the people, which is the list an access need finally gets acted on from.
//
// TICKET-LEVEL, not member-level. The CPD list dedupes by member, and it has to:
// a certificate belongs to a person. This one must not, for two reasons that
// pull the same way — a booking for three places is three seats with three
// different names on them (§85), and each of those seats can carry its own
// access need. Deduping would hide two of the three from the room.

/** One booked place. */
export type Attendee = {
  /** The TICKET id — attendance is ticked per seat, not per person. */
  id: string;
  /** The person IN this place (a member, or a contact created on the spot —
   *  §85). Null: nobody known, a place of an older booking of several whose
   *  guest nobody named. */
  memberId: string | null;
  name: string;
  email: string | null;
  ticketType: string | null;
  bookedAt: string;
  /** What the place cost where the booking recorded it (a committee member's
   *  free place taken off), otherwise its type's rate. */
  pricePennies: number | null;
  /** What staff act on, already resolved: the member's own record where they
   *  have one, this booking's answer otherwise (lib/access-needs.ts). */
  accessNeeds: string | null;
  /** Given when booking a catered event that asks (lib/dietary.ts). */
  dietary: string | null;
  attended: boolean;
  cancelledAt: string | null;
  /** Why it was cancelled: staff reconciling a refund need the reason, not just
   *  the fact (§102). */
  cancellationReason: string | null;
  /** A CURRENT member of the Society — services/membership-check.ts, the one
   *  definition. The Members / Non-members split. */
  isMember: boolean;
  /** Booked on a concession rate — the event's own tier says so, rather than the
   *  label being read for the word "student". A declared rate or a student
   *  members' rate (lib/ticket-audience.ts `isReducedRate`). */
  isConcession: boolean;
  /** Who the place's ticket type is for (lib/ticket-audience.ts). Null when
   *  the type has been removed since. */
  audience: TicketAudience | null;
  /** When the booker confirmed they are eligible for a declared rate; null
   *  otherwise, and on places booked before the tick was asked. */
  declaredAt: string | null;
  /** A certificate has already been issued to this person for this event, so the
   *  "Certificates due" chip can mean what it says. */
  certificateIssued: boolean;
  /** Somebody is in this place (lib/event-attendance.ts `isOwnSeat`): only
   *  such a place certificates anyone. */
  ownSeat: boolean;
  /** Zoom's report saw this place join; null where Zoom is not the record
   *  (lib/event-attendance.ts `zoomRecordDecides`). */
  zoomSeen: boolean | null;
};

export type AttendeeList = {
  event: {
    id: string;
    title: string;
    slug: string;
    /** Full date, formatted — the screen never re-formats a date itself. */
    date: string;
    startsAt: string;
    capacity: number | null;
    cpdHours: number | null;
    cancelled: boolean;
    /** The Society supplies the food, and whether it asks (lib/dietary.ts). */
    catered: boolean;
    asksDietary: boolean;
    /** Has the event happened? The whole screen switches on this: an upcoming
     *  event is a room to prepare, a past one is attendance to mark and
     *  certificates to issue. */
    past: boolean;
    /** Harbour made this online event's Zoom meeting, so staff can read Zoom's
     *  record of who joined (`readZoomRecord`). */
    zoomMeeting: boolean;
    /** When Zoom's record was last read; null while unread. Once read it
     *  decides attendance (lib/event-attendance.ts `zoomRecordDecides`). */
    zoomReadAt: string | null;
  };
  counts: {
    booked: number;
    cancelled: number;
    placesLeft: number | null;
    attended: number;
    noShows: number;
    members: number;
    nonMembers: number;
    concessions: number;
    withAccessNeeds: number;
    withDietary: number;
    certificatesDue: number;
  };
  rows: Attendee[];
  /** The event's hosts and speakers with a person record: no ticket, so not in
   *  `rows`, but owed a certificate like an attendee (services/cpd-certificates.ts). */
  programme: ProgrammeAttendee[];
};

/**
 * Every booked place on one event, with the counts the head and the chips read.
 *
 * Cancelled bookings are INCLUDED and flagged: they are behind the "Cancelled"
 * chip, they are excluded from every count that describes the room, and a list
 * that silently dropped them is the one somebody takes to the door. Events
 * (read).
 */
export async function listAttendees(actor: Actor, eventId: string, now: Date = new Date()): Promise<AttendeeList | null> {
  if (!UUID_RE.test(eventId)) return null;
  await assertEventAccess(actor, eventId, "read");
  const [ev] = await db
    .select({ id: events.id, title: events.title, slug: events.slug, startsAt: events.startsAt, endsAt: events.endsAt, capacity: events.capacity, cpdHours: events.cpdHours, cancelledAt: events.cancelledAt, format: events.format, onlinePlatform: events.onlinePlatform, zoomMeetingId: events.zoomMeetingId, zoomReportReadAt: events.zoomReportReadAt, catered: events.catered, asksDietary: events.asksDietary })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);
  if (!ev) return null;
  const past = eventHasPassed(ev, now);
  const whenForAttendance = { startsAt: ev.startsAt, endsAt: ev.endsAt, zoomConnected: zoomRecordDecides(ev) };

  const rows = await db
    .select({
      id: eventTickets.id,
      memberId: eventTickets.memberId,
      seatPennies: eventTickets.pricePennies,
      attendeeName: eventTickets.attendeeName,
      attendeeEmail: eventTickets.attendeeEmail,
      ticketType: eventTickets.ticketType,
      typeId: ticketTypeOf(),
      bookingAccessNeeds: eventTickets.accessNeeds,
      dietary: eventTickets.dietaryRequirements,
      attended: eventTickets.attended,
      attendedAt: eventTickets.attendedAt,
      zoomMinutes: eventTickets.zoomAttendedMinutes,
      cancelledAt: eventTickets.cancelledAt,
      cancellationReason: eventTickets.cancellationReason,
      declaredAt: eventTickets.eligibilityDeclaredAt,
      createdAt: eventTickets.createdAt,
      memberFirst: members.firstName,
      memberLast: members.lastName,
      memberFullName: members.fullName,
      memberAccessNeeds: members.accessNeeds,
      memberEmail: members.email,
    })
    .from(eventTickets)
    .leftJoin(members, eq(members.id, eventTickets.memberId))
    .where(eq(eventTickets.eventId, eventId));

  // The event's own tiers decide price and concession — never the label read for
  // the word "student". An event may call its reduced rate anything at all, and
  // "Student / unwaged" is one of the two the seed actually uses.
  //
  // Matched by the type's ID (services/event-ticket-type.ts), so a type renamed
  // after people booked it still says which of them came on a concession. The
  // row goes on SHOWING the label it was booked under.
  const tiers = await db
    .select({ id: eventTicketTypes.id, pricePennies: eventTicketTypes.pricePennies, audience: eventTicketTypes.audience, concession: eventTicketTypes.concession, studentMembersOnly: eventTicketTypes.studentMembersOnly })
    .from(eventTicketTypes)
    .where(eq(eventTicketTypes.eventId, eventId));
  const tierBy = new Map(tiers.map((t) => [t.id, t]));

  const personIds = [...new Set(rows.map((r) => r.memberId).filter((id): id is string => !!id))];
  // 🛑 CURRENT MEMBERS, not "has ever held a membership row". Lapsed, archived
  // and erased do not count, on every screen: the Members / Non-members split is
  // the one figure here that says who is in the room on what terms.
  //
  // `currentMemberIds` is the shared predicate asked of the whole list at once
  // (services/membership-check.ts). Not a copy of it: the same three clauses,
  // one round trip.
  const memberIds = await currentMemberIds(personIds);
  const certified = new Set(
    personIds.length === 0
      ? []
      : (
          await db
            .select({ memberId: cpdCertificateNumbers.memberId })
            .from(cpdCertificateNumbers)
            .where(and(eq(cpdCertificateNumbers.eventId, eventId), inArray(cpdCertificateNumbers.memberId, personIds)))
        ).map((c) => c.memberId),
  );

  const attendees: Attendee[] = rows
    .map((r) => {
      const tier = r.typeId ? tierBy.get(r.typeId) : undefined;
      return {
        id: r.id,
        memberId: r.memberId,
        // The record's name first, the name typed for the place after it: a
        // place with nobody on it has only what was typed.
        name:
          nameOf({ fullName: r.memberFullName, firstName: r.memberFirst, lastName: r.memberLast }) ||
          r.attendeeName?.trim() ||
          "Guest",
        email: r.memberEmail ?? r.attendeeEmail,
        ticketType: r.ticketType,
        bookedAt: r.createdAt.toISOString(),
        pricePennies: r.seatPennies ?? tier?.pricePennies ?? null,
        // 🛑 THE RECORD WINS ONLY WHERE THE PLACE IS THE PERSON'S OWN. Each place
        // in a group booking is its own person's, so the record joined is the
        // guest's, never the booker's: a booker who needs a hearing loop must not
        // suppress their guest's "step-free access" (§85). A place with nobody on
        // it has only what was typed for it (`isOwnSeat`, lib/event-attendance.ts).
        accessNeeds: resolveAccessNeeds({
          fromRecord: isOwnSeat(r) ? r.memberAccessNeeds : null,
          fromBooking: r.bookingAccessNeeds,
        }),
        dietary: r.dietary?.trim() || null,
        // The one rule (lib/event-attendance.ts): the stored default-on-pass
        // applied on read, so a list that is merely looked at writes nothing,
        // and the member's history says what this column says.
        attended: ticketAttended(r, whenForAttendance, now),
        // Zoom's report saw this place join (only where Harbour made the meeting).
        zoomSeen: whenForAttendance.zoomConnected ? r.zoomMinutes != null : null,
        cancelledAt: r.cancelledAt ? r.cancelledAt.toISOString() : null,
        cancellationReason: r.cancellationReason,
        isMember: !!r.memberId && memberIds.has(r.memberId),
        isConcession: !!tier && isReducedRate(tier),
        audience: tier ? ticketAudience(tier) : null,
        declaredAt: r.declaredAt ? r.declaredAt.toISOString() : null,
        certificateIssued: !!r.memberId && certified.has(r.memberId),
        ownSeat: isOwnSeat(r),
      };
    })
    // Surname order is what a door list is read in. Cancelled last, whatever
    // their name: they are not in the room.
    .sort((a, b) => (a.cancelledAt ? 1 : 0) - (b.cancelledAt ? 1 : 0) || surname(a.name).localeCompare(surname(b.name), "en-GB") || a.name.localeCompare(b.name, "en-GB"));

  const live = attendees.filter((a) => !a.cancelledAt);
  const withNeeds = live.filter((a) => !!a.accessNeeds);
  const attended = live.filter((a) => a.attended);
  const counts = {
    booked: live.length,
    cancelled: attendees.length - live.length,
    placesLeft: ev.capacity == null ? null : Math.max(0, ev.capacity - live.length),
    attended: attended.length,
    noShows: live.length - attended.length,
    members: live.filter((a) => a.isMember).length,
    nonMembers: live.filter((a) => !a.isMember).length,
    concessions: live.filter((a) => a.isConcession).length,
    withAccessNeeds: withNeeds.length,
    withDietary: live.filter((a) => !!a.dietary).length,
    // Due, not simply attended: somebody already sent a certificate is not owed
    // a second one, which is the whole reason the chip is worth having. And
    // only a place with somebody in it: nobody else has a record to carry one.
    certificatesDue: attendees.filter(certificateOwed).length,
  };
  const { programmeAttendees } = await import("./cpd-certificates.js");
  const programme = await programmeAttendees(eventId, now);
  // Programme people the dialog offers on top of the ticket holders it lists.
  const dueOnTicket = new Set(attendees.filter(certificateOwed).map((a) => a.memberId));
  counts.certificatesDue += programme.filter((p) => p.attended && !p.certificateIssued && !dueOnTicket.has(p.memberId)).length;

  return {
    event: {
      id: ev.id,
      title: ev.title,
      slug: ev.slug,
      date: eventDays(ev.startsAt, ev.endsAt),
      startsAt: ev.startsAt.toISOString(),
      capacity: ev.capacity,
      cpdHours: ev.cpdHours,
      cancelled: !!ev.cancelledAt,
      catered: ev.catered,
      asksDietary: eventAsksDietary(ev),
      past,
      zoomMeeting: hasHarbourZoomMeeting(ev),
      zoomReadAt: ev.zoomReportReadAt ? ev.zoomReportReadAt.toISOString() : null,
    },
    counts,
    // For a key: names and emails need Name and email, access needs Private
    // details, who is a member Membership (lib/api-key-grants.ts `forKey`).
    rows: forKey(actor, attendees, { basic: ["name", "email"], private: ["accessNeeds", "dietary"], membership: ["isMember"] }),
    programme: forKey(actor, programme, { basic: ["name", "email"] }),
  };
}

/** An online event, still on Zoom, whose meeting Harbour made: the events
 *  Zoom's record can be read for. */
const hasHarbourZoomMeeting = (ev: { format: string; onlinePlatform: string | null; zoomMeetingId: string | null }): boolean =>
  ev.format === "online" && ev.onlinePlatform === "zoom" && !!ev.zoomMeetingId;

/**
 * Read Zoom's record of who joined, now, for an event that has started. The
 * queue reads it after the meeting ends and retries for hours; this is for a
 * report that came later than that, or never came. Events write.
 * `not_ready` when Zoom has no usable report yet; `error` for anything else,
 * which is logged.
 */
export async function readZoomRecord(actor: Actor, eventId: string, now: Date = new Date()): Promise<{ ok: true; seen: number } | { ok: false; reason: "not_ready" | "error" }> {
  if (!UUID_RE.test(eventId)) throw new ServiceError("not_found", "Event not found.");
  await assertEventAccess(actor, eventId, "write");
  const [ev] = await db
    .select({ startsAt: events.startsAt, format: events.format, onlinePlatform: events.onlinePlatform, zoomMeetingId: events.zoomMeetingId })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);
  if (!ev) throw new ServiceError("not_found", "Event not found.");
  if (!hasHarbourZoomMeeting(ev)) throw new ServiceError("invalid", "This event has no Zoom meeting made by Harbour.");
  if (ev.startsAt.getTime() > now.getTime()) throw new ServiceError("invalid", "The event hasn’t started yet.");
  const { reconcileEventAttendance, ZoomReportNotReady } = await import("./event-zoom.js");
  const { isZoomConfigured } = await import("./zoom.js");
  if (!(await isZoomConfigured())) {
    console.error(`[zoom-attendance] read again for event ${eventId}: Zoom is not configured`);
    return { ok: false, reason: "error" };
  }
  try {
    const r = await reconcileEventAttendance(eventId);
    return { ok: true, seen: r.matched };
  } catch (e) {
    if (e instanceof ZoomReportNotReady) return { ok: false, reason: "not_ready" };
    console.error(`[zoom-attendance] read again for event ${eventId} failed:`, e);
    return { ok: false, reason: "error" };
  }
}

/** Surname for sorting. Last whitespace-separated word — good enough for a door
 *  list, and it never reorders two people with the same name. */
const surname = (name: string): string => {
  const parts = name.trim().split(/\s+/);
  return (parts.length > 1 ? parts[parts.length - 1] : parts[0]) ?? "";
};

/**
 * Tick or untick ONE seat's attendance.
 *
 * Per ticket, not per member: a booking for three is three seats and two of them
 * may not have turned up. Stamps `attendedAt` so it counts as an explicit
 * decision and the default-on-pass leaves it alone afterwards. Events write.
 */
export async function setTicketAttendance(actor: Actor, ticketId: string, attended: boolean): Promise<boolean> {
  if (!UUID_RE.test(ticketId)) return false;
  await assertTicketAccess(actor, ticketId, "write");
  const [t] = await db.select({ id: eventTickets.id, cancelledAt: eventTickets.cancelledAt }).from(eventTickets).where(eq(eventTickets.id, ticketId)).limit(1);
  // A cancelled booking freed its seat; marking it attended would put somebody
  // in the room who was told they were not coming.
  if (!t || t.cancelledAt) return false;
  await db.update(eventTickets).set({ attended, attendedAt: new Date() }).where(eq(eventTickets.id, ticketId));
  return true;
}

type Cell = string | number | null | undefined;

/** The CSV with only the named columns (all of them when none are named). */
function pickColumns(columns: readonly string[] | undefined, header: readonly string[], rows: readonly (readonly Cell[])[]): string {
  if (!columns || columns.length === 0) return toCsv(header, rows);
  const wanted = new Set(columns.map((c) => c.trim().toLowerCase()));
  const unknown = [...wanted].filter((c) => !header.some((h) => h.toLowerCase() === c));
  if (unknown.length > 0) throw new ServiceError("invalid", `No such column: ${unknown.join(", ")}. The columns are ${header.join(", ")}.`);
  const keep = header.flatMap((h, i) => (wanted.has(h.toLowerCase()) ? [i] : []));
  return toCsv(
    keep.map((i) => header[i]!),
    rows.map((r) => keep.map((i) => r[i])),
  );
}

/**
 * THE ATTENDEE LIST AS A CSV (§147 routes the export here; §125 gives it its
 * dialog).
 *
 * 🛑 IT IS BUILT FROM `listAttendees`, NOT FROM ITS OWN QUERY, and that is the
 * point rather than a saving. The screen's Members / Non-members split turns on
 * `currentMemberIds` (a lapsed membership does not count), and a second query
 * here would be a second definition of "member", free to drift from the one on
 * the screen the export is taken from. The People export is written the same
 * way, over `listMembers`.
 *
 * 🛑 THE WHOLE LIST, NOT THE FILTERED VIEW. The chips and the search box are
 * client-side, so honouring them would mean re-deriving the visible set on the
 * server from parameters — the thing `exportPeople`'s comment refuses, one step
 * worse because there it is ids and here it would be a re-implementation of the
 * filter. The dialog says so in as many words, and the row count it shows is
 * this file's, not the "SHOWING n" line's.
 *
 * Cancelled bookings are in the file and flagged, exactly as they are on the
 * screen: a door list that silently dropped them is the one somebody takes to
 * the door.
 *
 * Events (write). Taking the list is a bigger act than reading it — the same
 * reason `exportPeople` takes `people:write` off a screen anyone with `read`
 * can look at.
 *
 * `columns` keeps only those columns, named as the file heads them ("Name",
 * "Email"), in the file's order: an agent asked for "name and email only"
 * (services/mcp.ts). A name the file has no column for is refused.
 */
export async function exportEventAttendees(actor: Actor, eventId: string, now: Date = new Date(), columns?: readonly string[]): Promise<ExportResult | null> {
  if (!UUID_RE.test(eventId)) return null;
  await assertEventAccess(actor, eventId, "write");
  const list = await listAttendees(actor, eventId, now);
  if (!list) return null;

  // Dietary notes only on a catered event's list: elsewhere the column
  // would be blank on every row.
  const dietary = list.event.catered;
  const csv = pickColumns(
    columns,
    // House format rules: `Yes`/`No` literally, dates `YYYY-MM-DD`, money as a
    // decimal with no symbol, blank means blank. The formatters are the shared
    // ones (lib/export-format.ts) rather than a private copy of "how do we
    // write a date".
    //
    // 🛑 NO `Currency` COLUMN, where the whole-database export has one. That one
    // feeds an importer with no account-level currency, so the value has to
    // stand alone; a ticket price has no currency of its own anywhere in the
    // schema, and a column reading GBP on all fourteen rows of one event's door
    // list is a column nobody reads.
    ATTENDEE_EXPORT_COLUMNS.filter((c) => dietary || c !== "Dietary notes"),
    list.rows.map((a) => [
      plain(a.name),
      plain(a.email),
      plain(a.ticketType),
      a.audience ? TICKET_AUDIENCE_LABEL[a.audience] : "",
      money(a.pricePennies),
      isoDate(a.bookedAt),
      // The one definition of "a member of the Society", carried straight off
      // the row the screen renders from.
      yesNo(a.isMember),
      yesNo(a.isConcession),
      isoDate(a.declaredAt),
      // Free text somebody typed, so it is flattened to one line rather than
      // trusted to survive as a quoted newline in every spreadsheet.
      oneLine(a.accessNeeds),
      ...(dietary ? [oneLine(a.dietary)] : []),
      // 🛑 BLANK UNTIL THE EVENT HAS HAPPENED. `attended` is false on every row
      // of an upcoming event because nobody has been ticked off yet — writing
      // "No" there would state that fourteen people did not attend an event
      // that has not started. Blank means blank, which is the house rule and
      // also the truth.
      list.event.past ? yesNo(a.attended) : "",
      isoDate(a.cancelledAt),
      oneLine(a.cancellationReason),
    ]),
  );

  // Personal data leaving the system, so it is recorded like its siblings — and
  // the bytes and the line are one operation, which is the whole argument for
  // the export being a POST rather than a link (src/admin/download.ts).
  await recordAudit({
    actor,
    action: "export.event_attendees",
    subjectLabel: list.event.title,
    // 🛑 NO `subjectId`: it is a foreign key to members, so an event id there
    // violates the constraint and recordAudit swallows its own errors — the
    // entry would simply never appear. Same as updateEvent.
    detail: { eventId: list.event.id, rows: list.rows.length },
  });

  return { filename: attendeeExportFilename(list.event.slug), csv, count: list.rows.length };
}

/**
 * THE CATERING LIST: everybody the Society feeds at this event, the booked
 * places and the speakers and hosts on the programme, with names and dietary
 * requirements only (lib/dietary.ts). What a caterer is handed, so nothing
 * else about anybody travels with it.
 *
 * Live places only: a cancelled place is not eating. A person both booked
 * and on the programme appears once, as a speaker or host, with their booking's
 * answer where the programme has none. Events (read), as the attendee list.
 */
export async function cateringList(actor: Actor, eventId: string): Promise<{ event: AttendeeList["event"]; rows: CateringRow[]; people: string[] } | null> {
  const list = await listAttendees(actor, eventId);
  if (!list) return null;
  const speakers = await db
    .select({
      memberId: eventPeople.memberId,
      guestName: eventPeople.name,
      role: eventPeople.role,
      dietary: eventPeople.dietaryRequirements,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
    })
    .from(eventPeople)
    .innerJoin(members, and(eq(members.id, eventPeople.memberId), isNull(members.deletedAt)))
    .where(eq(eventPeople.eventId, eventId))
    .orderBy(eventPeople.position);
  const live = list.rows.filter((a) => !a.cancelledAt);
  const bookedAnswer = new Map(live.filter((a) => a.memberId && a.dietary).map((a) => [a.memberId!, a.dietary!]));
  const onProgramme = new Set(speakers.map((p) => p.memberId));
  const rows: CateringRow[] = [
    ...speakers.map((p) => ({
      name: p.guestName?.trim() || nameOf({ fullName: p.fullName, firstName: p.firstName, lastName: p.lastName }) || "Speaker",
      kind: p.role,
      dietary: p.dietary?.trim() || bookedAnswer.get(p.memberId) || null,
    })),
    ...live.filter((a) => !a.memberId || !onProgramme.has(a.memberId)).map((a) => ({ name: a.name, kind: "attendee" as const, dietary: a.dietary })),
  ];
  const seats = live.filter((a) => !a.memberId || !onProgramme.has(a.memberId));
  // Who is on it, for a key's hourly cap on people (services/api-key-guard.ts).
  const people = [...speakers.map((p) => p.memberId), ...seats.map((a) => a.memberId ?? `ticket:${a.id}`)];
  // For a key, the names need Name and email, the dietary notes Private
  // details (lib/api-key-grants.ts `forKey`).
  return { event: list.event, rows: forKey(actor, rows, { basic: ["name"], private: ["dietary"] }), people };
}

/** The catering list as a CSV, audited like the attendee export. Events
 *  (write), for the same reason: taking a list is a bigger act than reading it. */
export async function exportCateringList(
  actor: Actor,
  eventId: string,
  opts: { beforeAudit?: (people: string[]) => Promise<void> } = {},
): Promise<(ExportResult & { header: string[]; body: string[][] }) | null> {
  if (!UUID_RE.test(eventId)) return null;
  await assertEventAccess(actor, eventId, "write");
  const out = await cateringList(actor, eventId);
  if (!out) return null;
  // A key's tool counts the people before anything leaves (services/mcp.ts).
  await opts.beforeAudit?.(out.people);
  const header = ["Name", "Attending as", "Dietary notes"];
  const body = out.rows.map((r) => [plain(r.name), CATERING_KIND_LABEL[r.kind], oneLine(r.dietary)]);
  const csv = toCsv(header, body);
  await recordAudit({
    actor,
    action: "export.event_catering",
    subjectLabel: out.event.title,
    detail: { eventId: out.event.id, rows: out.rows.length },
  });
  return { filename: cateringExportFilename(out.event.slug), csv, count: out.rows.length, header, body };
}

// 🛑 THERE IS NO "EMAIL THE VENUE" (§95), on purpose. What it lacks is
// plumbing, not taste:
//
//   1. An event has a venue NAME and an address, not a contact. With no
//      `venue_email` the address is retyped per send, which is how a list of
//      named people's disabilities reaches the wrong venue.
//   2. Every other outbound message in the product is logged (§47, §82); this
//      one would send special-category data about named people with no record
//      of what went, to whom, or when.
//   3. Nobody has decided what a venue is told. The member's own five sentences
//      is not obviously right, and a summary is what §94 bans. That is a policy
//      question for the office.
//
// Printing stands: a sheet the office hands over is a human act with a human
// accountable for it. An email needs `venue_email` on the event, one fixed
// template, and a line on the event's activity log. Do not add it without
// those three.
