import { and, eq, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";

import { db } from "../db/client.js";
import { eventPeople, eventTickets, events } from "../db/schema/index.js";
import { isEventHost } from "./event-organisers.js";
import { UUID_RE } from "../lib/ids.js";
import { assembleMemberEventActivity, type MemberEventActivity, type MemberEventActivityRow } from "../lib/member-activity.js";
import { zoomConnectedCol } from "./event-attendance-sql.js";

// What one member has done with the Society's events: spoken (picked from People,
// or as a guest speaker), hosted, organised, attended,
// booked, or had a booking cancelled. The facts the record's Events chip
// shows, read from the person's end.
//
// 🛑 ONE QUERY, NOT ONE PER TABLE: the facts live in separate tables, and a
// `union all` makes one round trip on a screen that already makes several.
// That is why this is a service of its own rather than more lines in members.ts.
//
// 🛑 NO AUTHORISATION HERE, for the reason `getMemberHistory` gates itself on
// PEOPLE rather than on EVENTS: this is a fact about the person, read on the
// person's record, and borrowing the events gate would hide it from a registrar
// looking at a member.
//
// 🛑 THIS FILE DOES NOT IMPORT services/events.ts OR services/members.ts. It is
// imported BY members.ts, so the arrow points one way.

/** SQL `null` of the right type, so the arms of the union line up. */
const noTimestamp = sql<Date | null>`null::timestamptz`;

export async function memberEventActivity(memberId: string, now: Date = new Date()): Promise<MemberEventActivity[]> {
  if (!UUID_RE.test(memberId)) return [];

  // Speaker / host, from the event's people list (`event_people`): a member
  // picked from People, or a guest speaker linked by their email.
  const roles = db
    .select({
      refId: eventPeople.id,
      eventId: events.id,
      title: events.title,
      startsAt: events.startsAt,
      endsAt: events.endsAt,
      source: sql<MemberEventActivityRow["source"]>`'role'`.as("source"),
      // `::text` on both sides: the enum and the empty string cannot union
      // otherwise, and the column is read back through `isEventPersonRole`.
      role: sql<string>`${eventPeople.role}::text`.as("role"),
      attended: sql<boolean>`false`.as("attended"),
      zoomConnected: sql<boolean>`false`.as("zoom_connected"),
      attendedAt: noTimestamp.as("attended_at"),
      bookedAt: noTimestamp.as("booked_at"),
      cancelledAt: noTimestamp.as("cancelled_at"),
    })
    .from(eventPeople)
    .innerJoin(events, eq(events.id, eventPeople.eventId))
    .where(and(eq(eventPeople.memberId, memberId), eq(eventPeople.role, "speaker")));

  // Host: on the event's Hosts list, whether or not they also speak there (one
  // row, both roles). `refId` is the event's id: one row per event.
  const hosting = db
    .select({
      refId: events.id,
      eventId: events.id,
      title: events.title,
      startsAt: events.startsAt,
      endsAt: events.endsAt,
      source: sql<MemberEventActivityRow["source"]>`'role'`.as("source"),
      role: sql<string>`'host'::text`.as("role"),
      attended: sql<boolean>`false`.as("attended"),
      zoomConnected: sql<boolean>`false`.as("zoom_connected"),
      attendedAt: noTimestamp.as("attended_at"),
      bookedAt: noTimestamp.as("booked_at"),
      cancelledAt: noTimestamp.as("cancelled_at"),
    })
    .from(eventPeople)
    .innerJoin(events, eq(events.id, eventPeople.eventId))
    .where(and(eq(eventPeople.memberId, memberId), isEventHost));

  // A place held: attended, booked, or cancelled. The assembly decides which.
  const tickets = db
    .select({
      refId: eventTickets.id,
      eventId: events.id,
      title: events.title,
      startsAt: events.startsAt,
      endsAt: events.endsAt,
      source: sql<MemberEventActivityRow["source"]>`'ticket'`.as("source"),
      role: sql<string>`''::text`.as("role"),
      attended: eventTickets.attended,
      zoomConnected: zoomConnectedCol().as("zoom_connected"),
      attendedAt: eventTickets.attendedAt,
      bookedAt: eventTickets.createdAt,
      cancelledAt: eventTickets.cancelledAt,
    })
    .from(eventTickets)
    .innerJoin(events, eq(events.id, eventTickets.eventId))
    .where(eq(eventTickets.memberId, memberId));

  const rows = await unionAll(roles, tickets, hosting);

  // 🛑 A UNION LOSES DRIZZLE'S COLUMN DECODERS, SILENTLY. Through a plain
  // `select`, `events.starts_at` arrives as a Date; through `unionAll` it arrives
  // as the driver's string, and the types do not say so. Every timestamp goes
  // through `asDate`, or the sort throws `at.getTime is not a function`.
  return assembleMemberEventActivity(
    rows.map((r) => ({
      refId: String(r.refId),
      eventId: String(r.eventId),
      title: String(r.title),
      startsAt: asDate(r.startsAt)!,
      endsAt: asDate(r.endsAt),
      source: r.source,
      role: r.role ?? "",
      attended: r.attended === true,
      zoomConnected: r.zoomConnected === true,
      attendedAt: asDate(r.attendedAt),
      bookedAt: asDate(r.bookedAt),
      cancelledAt: asDate(r.cancelledAt),
    })),
    now,
  );
}

const asDate = (v: unknown): Date | null => (v == null ? null : v instanceof Date ? v : new Date(String(v)));
