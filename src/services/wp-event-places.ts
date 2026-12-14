import { and, eq, inArray, ne, sql, type SQL } from "drizzle-orm";

import { db } from "../db/client.js";
import { contributions, eventTickets, membershipPeriods } from "../db/schema/index.js";

// PLACES WORDPRESS SOLD, counted from the payments import's ticket rows.
//
// A WordPress ticket for an event BEFORE the cut-over comes across as money,
// never as a seat (docs/migration/wp-payments-import.md): each paid WooCommerce line is one
// `event_ticket` contribution carrying the Harbour event (`metadata.eventId`)
// and how many tickets the line bought (`metadata.quantity`). This reads that
// quantity as the event's places, so an event held before Harbour reports a
// headcount beside its income. No `event_tickets` row is made: the people who
// came are not known, only how many places were paid for.
//
// 🛑 A LINE REFUNDED IN FULL HOLDS NO PLACE, as a cancelled Harbour ticket
// holds none. A partial refund keeps its places: WordPress does not say which
// ticket of a line was returned. A free WordPress ticket was never imported (a
// line with no money is skipped), so it is not counted here either.
//
// 🛑 A LINE THAT HAS A SEAT IS NOT COUNTED HERE. For an event after the
// freeze the import also makes the seats (`event_tickets` pointing at the line,
// `source_ref wp:item:…`), and those are counted as seats everywhere: counting
// the line's quantity too would count every place twice. `lineHasSeat` is the
// one test, shared with the money reads (services/event-money.ts, reports.ts),
// which would otherwise add the same payment through its seat and by its
// metadata.
//
// 🛑 DISPLAY AND REPORTING ONLY. Booking's capacity check (`ticketCountFor`)
// counts Harbour's own seats and nothing else.

/** The imported line has a seat (the import made one for an event after the
 *  freeze): its places and money are read through the seat, not here. The
 *  outer column is written out whole, as `memberWhenPaid` below explains. */
export const lineHasSeat: SQL = sql`exists (select 1 from ${eventTickets} where ${eventTickets.contributionId} = "contributions"."id")`;

/** The imported rows this counts: WordPress tickets (`wpItemId`) still standing. */
const importedTickets = (eventIds?: string[]): SQL =>
  and(
    eq(contributions.type, "event_ticket"),
    sql`${contributions.metadata}->>'wpItemId' is not null`,
    ne(contributions.status, "refunded"),
    sql`not ${lineHasSeat}`,
    eventIds ? inArray(sql`${contributions.metadata}->>'eventId'`, eventIds) : sql`${contributions.metadata}->>'eventId' is not null`,
  )!;

/** One line's places: its quantity, or one where the import recorded none. */
const placesOf = sql<number>`coalesce(nullif(${contributions.metadata}->>'quantity', '')::int, 1)`;

/** Places WordPress sold, by Harbour event id. Every event, or just `eventIds`. */
export async function wpPlacesByEvent(eventIds?: string[]): Promise<Map<string, number>> {
  if (eventIds && eventIds.length === 0) return new Map();
  const eventId = sql<string>`${contributions.metadata}->>'eventId'`;
  const rows = await db
    .select({ eventId, n: sql<number>`sum(${placesOf})::int` })
    .from(contributions)
    .where(importedTickets(eventIds))
    .groupBy(eventId);
  return new Map(rows.map((r) => [r.eventId, Number(r.n)]));
}

/** Places WordPress sold for one event. */
export async function wpPlacesFor(eventId: string): Promise<number> {
  return (await wpPlacesByEvent([eventId])).get(eventId) ?? 0;
}

/**
 * `memberAtInstant` (services/membership-history.ts) for a line. 🛑 The outer
 * columns are written out whole: in a query on one table drizzle leaves a
 * column unqualified, and inside this subquery a bare "member_id" is the
 * period's own, which made every payer a member.
 */
const memberWhenPaid = sql<boolean>`exists (
  select 1 from ${membershipPeriods}
  where ${membershipPeriods.memberId} = "contributions"."member_id"
    and ${membershipPeriods.startedAt} <= "contributions"."created_at"
    and (${membershipPeriods.endedAt} is null or ${membershipPeriods.endedAt} > "contributions"."created_at")
)`;

/**
 * The imported lines one by one, for a report that splits places by who paid:
 * whether the payer was a member when they paid (`memberAtInstant`, as the
 * Conference tickets report asks it of a Harbour seat), and how many places.
 * A payer Harbour does not hold was not a member it knows of.
 */
export async function wpPlaceLines(eventIds: string[]): Promise<{ eventId: string; member: boolean; places: number }[]> {
  if (eventIds.length === 0) return [];
  const rows = await db
    .select({
      eventId: sql<string>`${contributions.metadata}->>'eventId'`,
      member: memberWhenPaid,
      places: placesOf,
    })
    .from(contributions)
    .where(importedTickets(eventIds));
  return rows.map((r) => ({ eventId: r.eventId, member: Boolean(r.member), places: Number(r.places) }));
}
