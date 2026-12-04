import { and, eq, isNotNull, isNull, notInArray, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { cpdCertificateNumbers, eventPeople, eventTickets, events, members } from "../db/schema/index.js";
import { UUID_RE } from "../lib/ids.js";
import { platformIsIntegrated, type OnlinePlatform } from "../lib/event-platforms.js";
import { extensionLive } from "./extensions.js";
import {
  addRegistrant,
  cancelRegistrant,
  createEventMeeting,
  deleteEventMeeting,
  getEventMeeting,
  isZoomConfigured,
  meetingParticipants,
  updateEventMeeting,
} from "./zoom.js";

// Harbour's side of the Zoom integration: it owns the DB and decides WHEN to call
// Zoom; services/zoom.ts is the dumb API client. Split so the client stays
// testable without a database and the policy lives in one readable place.
//
// TWO GATES, like every other extension: the office has to switch Zoom on in
// Settings → Add-ons, AND the server has to have the credentials. The add-on is
// what lets the admin say it is off, what it needs, and how to turn it on.
//
// The CREATE paths take both gates. Revoke and teardown take only the env one, on
// purpose: if the office switches Zoom off we must still be able to tidy up the
// meetings and registrations we already made, and refusing to would strand them.
//
// Everything here is BEST-EFFORT and dormant-safe. A Zoom outage (or Zoom simply
// not being configured) must never stop someone booking an event or an admin
// saving one. A place with no personal link falls back to `events.joinUrl`,
// which holds a link only where the office pasted one: Harbour stores none for
// a meeting it made itself.

/** Switched on by the office AND configured on the server. The gate for anything
 *  that CREATES on Zoom's side. */
export async function zoomLive(): Promise<boolean> {
  return (await isZoomConfigured()) && (await extensionLive("zoom"));
}

/** Only online/hybrid events get a meeting; in-person ones never do. */
const isOnline = (format: string): boolean => format === "online" || format === "hybrid";

/** Scheduled length in minutes; Zoom needs one, so default an hour when the event
 *  has no end time (very common for our listings). */
function durationMinutes(startsAt: Date, endsAt: Date | null): number {
  if (!endsAt) return 60;
  const mins = Math.round((endsAt.getTime() - startsAt.getTime()) / 60_000);
  return mins > 0 ? mins : 60;
}

/**
 * Ensure a published, online event has a Zoom meeting — and that its time/title
 * stay in step. Called after an event is saved.
 *
 * Deliberately does NOT delete the meeting when an event is unpublished: people may
 * already hold links, and an admin toggling `published` off to tidy a listing
 * shouldn't silently break a booked session. Teardown is an explicit act
 * (`teardownEventMeeting`, on cancellation/deletion).
 */
export async function syncEventMeeting(eventId: string): Promise<void> {
  if (!UUID_RE.test(eventId) || !(await zoomLive())) return;
  try {
    const [ev] = await db
      .select({
        id: events.id,
        title: events.title,
        startsAt: events.startsAt,
        endsAt: events.endsAt,
        format: events.format,
        published: events.published,
        meetingId: events.zoomMeetingId,
        zoomJoinUrl: events.zoomJoinUrl,
        joinUrl: events.joinUrl,
        onlinePlatform: events.onlinePlatform,
      })
      .from(events)
      .where(eq(events.id, eventId))
      .limit(1);
    if (!ev) return;

    if (!ev.meetingId) {
      // Only mint a meeting once the event is real: published, online, and still to
      // come. Creating one for a past or draft event just litters the Zoom account.
      if (!ev.published || !isOnline(ev.format) || ev.startsAt.getTime() < Date.now()) return;
      // AND ONLY IF THE EVENT SAYS IT IS ON ZOOM. A personal registration link beats
      // events.join_url everywhere it is used (`personalJoinUrl || ev.joinUrl`), so a
      // Zoom meeting on an event hosted on Teams or Meet would send attendees to a
      // Zoom room while the organiser hosts on Teams.
      //
      // The platform is a FIELD (migration 0133), never inferred from whether the
      // join-link box is empty: an organiser who pastes their own Zoom link still
      // wants the per-attendee registrations.
      if (!platformIsIntegrated(ev.onlinePlatform as OnlinePlatform | null)) return;
      const res = await createEventMeeting({
        topic: ev.title,
        startsAt: ev.startsAt,
        durationMinutes: durationMinutes(ev.startsAt, ev.endsAt),
      });
      if (!res.ok) return;
      await db
        .update(events)
        .set({ zoomMeetingId: res.meeting.meetingId, zoomMeetingUuid: res.meeting.meetingUuid, zoomJoinUrl: res.meeting.joinUrl })
        .where(eq(events.id, eventId));
      return;
    }

    // The organiser moved the event off Zoom before it ran: the meeting goes, so
    // nothing keeps treating Zoom's record as the register for a Teams or Meet event.
    if (ev.onlinePlatform && !platformIsIntegrated(ev.onlinePlatform as OnlinePlatform) && ev.startsAt.getTime() > Date.now()) {
      await teardownEventMeeting(eventId);
      return;
    }

    // A meeting made before its joining link was kept: fetch it once, as the
    // fallback for the speakers' and hosts' emails.
    if (!ev.zoomJoinUrl) {
      const got = await getEventMeeting(ev.meetingId);
      if (got.ok) await db.update(events).set({ zoomJoinUrl: got.meeting.joinUrl }).where(eq(events.id, eventId));
    }

    // Existing meeting: push the current title/time so a rescheduled event doesn't
    // leave attendees with a Zoom entry showing the old slot.
    await updateEventMeeting(ev.meetingId, {
      topic: ev.title,
      startsAt: ev.startsAt,
      durationMinutes: durationMinutes(ev.startsAt, ev.endsAt),
    });
  } catch {
    // Never let a Zoom problem fail an admin save.
  }
}

/**
 * Register one ticket holder and store THEIR unique join link.
 *
 * The host case is normal, not exceptional: a staff member who hosts the meeting
 * and also books a ticket can't be registered (Zoom code 3027). We leave their
 * ticket without a personal link; they start the meeting from Zoom as its host.
 * The surfaces fall back to `events.joinUrl`, which is empty for a meeting
 * Harbour made.
 */
export async function registerTicketHolder(ticketId: string): Promise<void> {
  if (!UUID_RE.test(ticketId) || !(await zoomLive())) return;
  try {
    const [row] = await db
      .select({
        ticketId: eventTickets.id,
        already: eventTickets.zoomRegistrantId,
        attendeeName: eventTickets.attendeeName,
        attendeeEmail: eventTickets.attendeeEmail,
        memberEmail: members.email,
        memberFirst: members.firstName,
        memberLast: members.lastName,
        meetingId: events.zoomMeetingId,
      })
      .from(eventTickets)
      .innerJoin(events, eq(events.id, eventTickets.eventId))
      .leftJoin(members, eq(members.id, eventTickets.memberId))
      .where(eq(eventTickets.id, ticketId))
      .limit(1);
    if (!row?.meetingId || row.already) return; // no meeting, or already registered

    const email = (row.memberEmail ?? row.attendeeEmail ?? "").trim();
    if (!email) return;
    const [fallbackFirst, ...fallbackRest] = (row.attendeeName ?? "").trim().split(/\s+/);
    const firstName = row.memberFirst ?? fallbackFirst ?? "Attendee";
    const lastName = row.memberLast ?? (fallbackRest.length ? fallbackRest.join(" ") : undefined);

    const res = await addRegistrant(row.meetingId, { email, firstName, ...(lastName ? { lastName } : {}) });
    if (!res.ok) return; // host_cannot_register included: fall back to the shared link
    await db
      .update(eventTickets)
      .set({ zoomRegistrantId: res.registrant.registrantId, zoomJoinUrl: res.registrant.joinUrl })
      .where(eq(eventTickets.id, ticketId));
  } catch {
    // A booking must succeed even if Zoom is having a bad day.
  }
}

/**
 * A speaker's or host's own joining link for the event's meeting. The meeting
 * takes registrations, so its plain link sends anyone not registered to Zoom's
 * registration form: they are registered as a ticket holder is (Zoom hands an
 * address already registered its same link). Their own place's link first, if
 * they booked one. Null when there is no meeting or Zoom refuses (the meeting's
 * own host, code 3027): the caller falls back to the meeting's link.
 */
export async function speakerJoinUrl(eventId: string, person: { id: string | null; email: string; firstName: string; lastName?: string }): Promise<string | null> {
  if (!UUID_RE.test(eventId) || !person.email.trim()) return null;
  try {
    const [ev] = await db.select({ meetingId: events.zoomMeetingId }).from(events).where(eq(events.id, eventId)).limit(1);
    if (!ev?.meetingId) return null;
    if (person.id) {
      const [ticket] = await db
        .select({ url: eventTickets.zoomJoinUrl })
        .from(eventTickets)
        .where(and(eq(eventTickets.eventId, eventId), eq(eventTickets.memberId, person.id), isNull(eventTickets.cancelledAt), isNotNull(eventTickets.zoomJoinUrl)))
        .limit(1);
      if (ticket?.url) return ticket.url;
    }
    if (!(await zoomLive())) return null;
    const res = await addRegistrant(ev.meetingId, { email: person.email.trim(), firstName: person.firstName || "Speaker", ...(person.lastName ? { lastName: person.lastName } : {}) });
    return res.ok ? res.registrant.joinUrl : null;
  } catch {
    return null;
  }
}

/** Revoke one person's link (ticket cancelled/refunded) and forget it locally, so
 *  nothing keeps showing them a link Zoom will now refuse. */
export async function revokeTicketRegistration(ticketId: string): Promise<void> {
  if (!UUID_RE.test(ticketId)) return;
  try {
    const [row] = await db
      .select({
        registrantId: eventTickets.zoomRegistrantId,
        attendeeEmail: eventTickets.attendeeEmail,
        memberEmail: members.email,
        memberId: eventTickets.memberId,
        eventId: events.id,
        guests: events.speakers,
        meetingId: events.zoomMeetingId,
      })
      .from(eventTickets)
      .innerJoin(events, eq(events.id, eventTickets.eventId))
      .leftJoin(members, eq(members.id, eventTickets.memberId))
      .where(eq(eventTickets.id, ticketId))
      .limit(1);
    // Clear our copy regardless — a stale link on our side is worse than an
    // orphaned Zoom registration.
    await db.update(eventTickets).set({ zoomRegistrantId: null, zoomJoinUrl: null }).where(eq(eventTickets.id, ticketId));
    if (!row?.meetingId || !row.registrantId || !(await isZoomConfigured())) return;
    const email = (row.memberEmail ?? row.attendeeEmail ?? "").trim();
    if (!email) return;
    // A speaker or host who booked shares their one Zoom registrant with the
    // link in their briefing: the registrant stays.
    const onProgramme =
      (row.memberId && (await db.select({ id: eventPeople.id }).from(eventPeople).where(and(eq(eventPeople.eventId, row.eventId), eq(eventPeople.memberId, row.memberId))).limit(1)).length > 0) ||
      (row.guests ?? []).some((g) => (g.email ?? "").trim().toLowerCase() === email.toLowerCase());
    if (!onProgramme) await cancelRegistrant(row.meetingId, email);
  } catch {
    // Best-effort.
  }
}

/**
 * The event is cancelled or deleted: end + remove its meeting so nobody is left
 * holding a working link to something nobody will host, and clear our columns.
 *
 * SAFETY: only ever acts on the meeting id stored on THIS event — never anything
 * discovered by listing the Zoom account.
 */
export async function teardownEventMeeting(eventId: string): Promise<void> {
  if (!UUID_RE.test(eventId)) return;
  try {
    const [ev] = await db.select({ meetingId: events.zoomMeetingId }).from(events).where(eq(events.id, eventId)).limit(1);
    if (ev?.meetingId && (await isZoomConfigured())) await deleteEventMeeting(ev.meetingId);
    await db
      .update(events)
      .set({ zoomMeetingId: null, zoomMeetingUuid: null, zoomJoinUrl: null, zoomReportReadAt: null, zoomLiveParticipants: null, zoomLiveUpdatedAt: null })
      .where(eq(events.id, eventId));
    await db.update(eventTickets).set({ zoomRegistrantId: null, zoomJoinUrl: null }).where(eq(eventTickets.eventId, eventId));
  } catch {
    // Best-effort.
  }
}

/** Zoom has no usable report yet: not found, or empty for an event with live
 *  places. Every other failure is a plain Error. */
export class ZoomReportNotReady extends Error {}

/**
 * Pull Zoom's participant report and mark who actually attended.
 *
 * Attendance is deliberately "did they join at all" — no minimum-duration
 * threshold (don't be big brother). Minutes are still stored, for interest and
 * in case a future policy wants them. A join that ended before the event's start
 * (someone trying their link the day before) is not attendance.
 *
 * Safe to run repeatedly and when no webhook ever arrived. It ticks only a place
 * nobody has decided: it never overrides a staff tick or untick (a staff untick
 * of someone Zoom saw stands, and `zoomAttendedMinutes` still says Zoom saw them).
 *
 * A successful read STAMPS the event (`zoomReportReadAt`): from then on Zoom's
 * record decides attendance (lib/event-attendance.ts `zoomRecordDecides`), and
 * the default the certificates wrote while the report was unread is withdrawn,
 * so only who Zoom saw, or staff ticked, counts.
 *
 * `occurrenceUuid` is the occurrence the job was queued for (the meeting.ended
 * webhook's UUID). Without one (staff reading it again) the stored UUID is read.
 */
export async function reconcileEventAttendance(eventId: string, occurrenceUuid?: string): Promise<{ matched: number }> {
  // READS attendance for a meeting that already exists, so the env gate only:
  // switching the add-on off must not lose the register for a meeting that ran.
  if (!UUID_RE.test(eventId) || !(await isZoomConfigured())) return { matched: 0 };
  const [ev] = await db
    .select({ meetingId: events.zoomMeetingId, meetingUuid: events.zoomMeetingUuid, startsAt: events.startsAt, endsAt: events.endsAt })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);
  if (!ev?.meetingId) return { matched: 0 };
  // Prefer a UUID: a numeric id only ever resolves to the most recent occurrence.
  const key = occurrenceUuid || ev.meetingUuid || ev.meetingId;

  const res = await meetingParticipants(key);
  // A failed fetch THROWS so the queue's retry runs it again (the report lags the
  // meeting): returning quietly would leave the event unread.
  if (!res.ok) {
    const msg = `Zoom participant report for event ${eventId} failed (${res.reason}${res.detail ? `: ${res.detail}` : ""})`;
    throw res.reason === "not_found" ? new ZoomReportNotReady(msg) : new Error(msg);
  }

  const tickets = await db
    .select({ id: eventTickets.id, registrantId: eventTickets.zoomRegistrantId, attendeeEmail: eventTickets.attendeeEmail, memberEmail: members.email })
    .from(eventTickets)
    .leftJoin(members, eq(members.id, eventTickets.memberId))
    // Never a cancelled or refunded place: a cancel and rebook leaves the old row
    // under the same email, and the tick must land on the live one.
    .where(and(eq(eventTickets.eventId, eventId), isNull(eventTickets.cancelledAt)));

  // An empty report for an event with live places is most likely one Zoom has
  // not finished building: throw, so the queue reads it again later.
  if (res.participants.length === 0 && tickets.length > 0) throw new ZoomReportNotReady(`Zoom participant report for event ${eventId} is empty`);

  type TicketRow = (typeof tickets)[number];
  const byRegistrant = new Map<string, TicketRow>();
  // Email is the fallback match: the report doesn't always carry a registrant id
  // (and never does for someone who joined via the shared host link).
  const byEmail = new Map<string, TicketRow>();
  for (const t of tickets) {
    if (t.registrantId) byRegistrant.set(t.registrantId, t);
    const email = (t.memberEmail ?? t.attendeeEmail ?? "").toLowerCase();
    if (email) byEmail.set(email, t);
  }

  const seen = new Map<string, number>();
  for (const p of res.participants) {
    if (p.leftAt && p.leftAt.getTime() < ev.startsAt.getTime()) continue;
    const ticket = (p.registrantId && byRegistrant.get(p.registrantId)) || (p.email && byEmail.get(p.email)) || null;
    if (ticket) seen.set(ticket.id, (seen.get(ticket.id) ?? 0) + p.minutes);
  }

  // The certificates' default (cpd-certificates.ts `materializeAttendanceDefaults`)
  // may have ticked every undecided place while the report was unread. Its stamp
  // is the event's end, which no tick shares.
  const { defaultAttendedAt } = await import("./cpd-certificates.js");
  const byDefault = defaultAttendedAt(ev);
  const now = new Date();
  await db.transaction(async (tx) => {
    for (const [ticketId, minutes] of seen) {
      // Zoom's report ticks a place nobody has decided, or one only the default
      // ticked; a staff tick or untick stands, and only the minutes are
      // recorded beside it.
      await tx
        .update(eventTickets)
        .set({
          zoomAttendedMinutes: minutes,
          attended: sql`case when ${eventTickets.attendedAt} is null or ${eventTickets.attendedAt} = ${byDefault.toISOString()}::timestamptz then true else ${eventTickets.attended} end`,
          attendedAt: sql`case when ${eventTickets.attendedAt} is null or ${eventTickets.attendedAt} = ${byDefault.toISOString()}::timestamptz then ${now.toISOString()}::timestamptz else ${eventTickets.attendedAt} end`,
        })
        .where(eq(eventTickets.id, ticketId));
    }
    // Every other place the default ticked goes back to undecided, in this same
    // write so a default written during the read is caught too. Except a place
    // whose person already holds a certificate number for the event: issued
    // stays issued (staff can still untick it).
    await tx
      .update(eventTickets)
      .set({ attended: false, attendedAt: null })
      .where(
        and(
          eq(eventTickets.eventId, eventId),
          isNull(eventTickets.cancelledAt),
          eq(eventTickets.attended, true),
          eq(eventTickets.attendedAt, byDefault),
          ...(seen.size ? [notInArray(eventTickets.id, [...seen.keys()])] : []),
          sql`not exists (select 1 from ${cpdCertificateNumbers} c where c.event_id = ${eventTickets.eventId} and c.member_id = ${eventTickets.memberId})`,
        ),
      );
    await tx.update(events).set({ zoomReportReadAt: now }).where(eq(events.id, eventId));
  });
  return { matched: seen.size };
}

/** Register any ticket holders who don't yet have a personal link — for a meeting
 *  created after people had already booked, or to recover from a Zoom outage. */
export async function backfillEventRegistrations(eventId: string): Promise<{ registered: number }> {
  // A CREATE path (it registers people), so both gates.
  if (!UUID_RE.test(eventId) || !(await zoomLive())) return { registered: 0 };
  const [ev] = await db.select({ meetingId: events.zoomMeetingId }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!ev?.meetingId) return { registered: 0 };
  const pending = await db
    .select({ id: eventTickets.id })
    .from(eventTickets)
    // Never a cancelled or refunded place: it must not sit on the meeting's list.
    .where(and(eq(eventTickets.eventId, eventId), isNull(eventTickets.zoomRegistrantId), isNull(eventTickets.cancelledAt)));
  let registered = 0;
  for (const t of pending) {
    await registerTicketHolder(t.id);
    registered += 1;
  }
  return { registered };
}
