import { and, count, desc, eq, gte, inArray, isNotNull, isNull, lt } from "drizzle-orm";

import { db } from "../db/client.js";
import { eventTickets, events } from "../db/schema/index.js";
import { typeBooked, typePlacesLeft } from "../lib/event-capacity.js";
import { CONFERENCE_CATEGORY } from "../lib/event-comp.js";
import { eventNudges, type PreviousSoldOut } from "../lib/event-nudges.js";
import type { EventTicketTier } from "../lib/event-tiers.js";
import { londonDayKey } from "../lib/format.js";
import { ticketTypeOf } from "./event-ticket-type.js";

/** What a listing already knows about each event: `EventSummary` and
 *  `EventDetail` both satisfy it. `tiers` carries the early rate's line. */
type NudgeSubject = { id: string; category: string | null; startsAt: Date; capacity: number | null; booked: number; tiers?: EventTicketTier[] };

/**
 * The encouraging lines for each of these events, most compelling first
 * (lib/event-nudges.ts decides which are true and how they read; this only
 * counts). Keyed by event id; an event with nothing true maps to [].
 *
 * Two grouped queries and one per category on the page, not one per event: the
 * /events list asks this for everything upcoming.
 *
 * 🛑 CANCELLED TICKETS COUNT FOR NOTHING HERE EITHER, the rule every count of
 * places in Harbour keeps (`ticketCountFor`). "14 booked this week" that
 * includes the four who cancelled is a number the organiser could not stand
 * behind.
 */
export async function nudgesFor(list: NudgeSubject[], now: Date = new Date(), isMember = false): Promise<Map<string, string[]>> {
  if (list.length === 0) return new Map();
  const ids = list.map((e) => e.id);
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
  // An early rate at its own "At most N places" is not one to name, so the
  // places each LIMITED type has taken are counted, and only where one has both
  // a limit and an end.
  const limitedEarly = list.filter((e) => e.tiers?.some((t) => t.maxPlaces != null && t.onSaleUntil != null)).map((e) => e.id);
  // By the type's id, the one rule for which type a ticket is (services/event-ticket-type.ts).
  const typeId = ticketTypeOf();
  const [called, recent, previous, byType] = await Promise.all([
    // A cancelled event says nothing to encourage a booking. The listings'
    // summary does not carry the flag, so it is asked for here.
    db
      .select({ id: events.id })
      .from(events)
      .where(and(inArray(events.id, ids), isNotNull(events.cancelledAt))),
    db
      .select({ eventId: eventTickets.eventId, n: count(eventTickets.id) })
      .from(eventTickets)
      .where(and(inArray(eventTickets.eventId, ids), isNull(eventTickets.cancelledAt), gte(eventTickets.createdAt, weekAgo)))
      .groupBy(eventTickets.eventId),
    lastOfEachKind([...new Set(list.map((e) => e.category).filter((c): c is string => !!c))], now),
    limitedEarly.length === 0
      ? Promise.resolve([] as { typeId: string | null; n: number }[])
      : db
          .select({ typeId, n: count(eventTickets.id) })
          .from(eventTickets)
          .where(and(inArray(eventTickets.eventId, limitedEarly), isNull(eventTickets.cancelledAt)))
          .groupBy(typeId),
  ]);
  // A type id belongs to one event, so the id alone is the key.
  const takenByType: Record<string, number> = {};
  for (const r of byType) if (r.typeId != null) takenByType[r.typeId] = Number(r.n);
  const thisWeek = new Map(recent.map((r) => [r.eventId, Number(r.n)]));
  const cancelled = new Set(called.map((c) => c.id));

  return new Map(
    list.map((e): [string, string[]] => {
      if (cancelled.has(e.id)) return [e.id, []];
      const prev = e.category ? previous.get(e.category) : undefined;
      let previousSoldOut: PreviousSoldOut = null;
      if (prev?.soldOut && prev.startsAt < e.startsAt) {
        if (e.category !== CONFERENCE_CATEGORY) previousSoldOut = "other";
        else previousSoldOut = Number(londonDayKey(prev.startsAt).slice(0, 4)) === Number(londonDayKey(e.startsAt).slice(0, 4)) - 1 ? "conference-last-year" : "conference";
      }
      const places = { capacity: e.capacity, booked: e.booked };
      const tiers = e.tiers?.filter((t) => t.maxPlaces == null || typePlacesLeft(t, typeBooked(takenByType, t), places) !== 0);
      const lines = eventNudges({ places, startsAt: e.startsAt, bookedThisWeek: thisWeek.get(e.id) ?? 0, previousSoldOut, tiers, isMember }, now);
      return [e.id, lines];
    }),
  );
}

/**
 * The most recent event of each kind that has already happened, and whether it
 * filled.
 *
 * 🛑 THE LAST ONE, NOT THE LAST ONE THAT SOLD OUT. Skipping back past an event
 * that didn't fill to find one that did would make "The last one sold out" a
 * sentence about some other year. So the newest past event is taken whatever it
 * was, and an uncapped one never counts as sold out: a room with no limit
 * cannot run out.
 *
 * Published and not called off; a cancelled event neither sold out nor didn't.
 */
async function lastOfEachKind(categories: string[], now: Date): Promise<Map<string, { startsAt: Date; soldOut: boolean }>> {
  if (categories.length === 0) return new Map();
  const rows = await db
    .selectDistinctOn([events.category], { id: events.id, category: events.category, startsAt: events.startsAt, capacity: events.capacity })
    .from(events)
    .where(and(inArray(events.category, categories), eq(events.published, true), isNull(events.cancelledAt), lt(events.startsAt, now)))
    .orderBy(events.category, desc(events.startsAt));
  if (rows.length === 0) return new Map();
  const taken = await db
    .select({ eventId: eventTickets.eventId, n: count(eventTickets.id) })
    .from(eventTickets)
    .where(and(inArray(eventTickets.eventId, rows.map((r) => r.id)), isNull(eventTickets.cancelledAt)))
    .groupBy(eventTickets.eventId);
  const takenBy = new Map(taken.map((t) => [t.eventId, Number(t.n)]));
  return new Map(
    rows.map((r) => [
      r.category ?? "",
      { startsAt: r.startsAt, soldOut: r.capacity != null && r.capacity > 0 && (takenBy.get(r.id) ?? 0) >= r.capacity },
    ]),
  );
}
