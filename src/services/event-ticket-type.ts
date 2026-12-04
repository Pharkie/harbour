// Which ticket type a ticket is — one rule, for every count and grouping by type.
//
// A ticket carries its type twice: `ticket_type`, the LABEL as booked, which is
// what it displays and is never rewritten; and `ticket_type_id`, which is what it
// is counted by, so a type renamed after people booked it keeps their places.
// Migration 20260927T153838 adds the id and backfills it.
//
// 🛑 THE ID CAN BE NULL, AND THE LABEL IS THE FALLBACK FOR THAT CASE ONLY. Three
// things leave a ticket with no id: its type was removed (the FK is ON DELETE SET
// NULL, so the seat survives), its label matched no type when the column was
// backfilled, or an older app version wrote it without one. A NULL id belongs to
// the event's first type, by position, carrying the ticket's label: the same type
// `bookEvent` books under a label and the backfill chose. A ticket matching
// neither has no type, and counts only in the total.
//
// So nothing counts `ticket_type = <label>` for itself: it asks `ticketTypeOf()`
// and compares ids.

import { sql, type SQL } from "drizzle-orm";

/**
 * The type id a ticket counts under, as SQL over `event_tickets`, or NULL for a
 * ticket that has none. Use it in a select, a `group by` or a `filter`; it reads
 * the ticket row of the query it is placed in, so that query must select FROM
 * `event_tickets` without an alias.
 *
 * `coalesce` stops at the id, so the subquery runs only for the NULL rows the
 * fallback exists for.
 *
 * 🛑 WRITTEN OUT, NOT INTERPOLATED FROM THE SCHEMA. drizzle prints a column in a
 * single-table SELECT list bare (`"event_id"`) and the same column in GROUP BY
 * qualified (`"event_tickets"."event_id"`). Bare, inside this subquery,
 * `event_id` binds to the INNER table (`ett.event_id = ett.event_id`, true for
 * every event), so a ticket falls back to any event's type with its label, and
 * Postgres refuses the GROUP BY because the two copies do not read alike.
 * Spelled with the table name, it reads the same wherever it is placed.
 */
export function ticketTypeOf(): SQL<string | null> {
  return sql<string | null>`coalesce(event_tickets.ticket_type_id, (
    select ett.id from event_ticket_types ett
    where ett.event_id = event_tickets.event_id and ett.label = event_tickets.ticket_type
    order by ett.position, ett.id
    limit 1
  ))`;
}
