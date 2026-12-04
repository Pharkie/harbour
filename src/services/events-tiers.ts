import { and, asc, count, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { eventTicketTypes, eventTickets, events } from "../db/schema/index.js";
import { ticketTypeOf } from "./event-ticket-type.js";
import { hasSaleEnd, saleLastDay, type EventTicketTier } from "../lib/event-tiers.js";
import { londonDayKey } from "../lib/format.js";

// An event's ticket tiers and how many places each has gone: the loaders the
// public views, the editor and booking share, and the headline price derived
// from the tiers. Re-exported by `services/events.ts`.

// The tier fields are declared ONCE, in client-safe `lib/event-tiers.ts`; this
// is that declaration under the name the service layer uses. Never hand-copy
// them here or in `src/admin/data.ts`: a copy drifts from the declaration.
export type TicketTier = EventTicketTier;

export async function ticketTiersFor(eventId: string): Promise<TicketTier[]> {
  return (await ticketTiersForMany([eventId])).get(eventId) ?? [];
}

/**
 * Tiers for a whole listing, in ONE query.
 *
 * Every summary carries its tiers because a card quotes the cheapest rate its
 * reader can actually book, and the two stored headline columns cannot express
 * one (lib/event-price.ts). Batched rather than per-card for the reason
 * `listEventsForAdmin` counts tickets in one grouped read: /events draws every
 * published event, and a query per row would make it the slowest page here.
 */
export async function ticketTiersForMany(eventIds: string[]): Promise<Map<string, TicketTier[]>> {
  const by = new Map<string, TicketTier[]>();
  if (eventIds.length === 0) return by;
  const rows = await db
    .select({
      eventId: eventTicketTypes.eventId,
      id: eventTicketTypes.id,
      label: eventTicketTypes.label,
      pricePennies: eventTicketTypes.pricePennies,
      audience: eventTicketTypes.audience,
      eligibility: eventTicketTypes.eligibility,
      concession: eventTicketTypes.concession,
      studentMembersOnly: eventTicketTypes.studentMembersOnly,
      maxPlaces: eventTicketTypes.maxPlaces,
      saleEndsOn: eventTicketTypes.saleEndsOn,
      saleEndsWeeksBefore: eventTicketTypes.saleEndsWeeksBefore,
      startsAt: events.startsAt,
    })
    .from(eventTicketTypes)
    .innerJoin(events, eq(events.id, eventTicketTypes.eventId))
    .where(inArray(eventTicketTypes.eventId, eventIds))
    .orderBy(asc(eventTicketTypes.position), asc(eventTicketTypes.id));
  for (const { eventId, startsAt, ...row } of rows) {
    // The type's last day on sale, resolved against the event's date on every
    // read, so "4 weeks before" follows the event when it moves.
    const tier: TicketTier = { ...row, onSaleUntil: saleLastDay(row, londonDayKey(startsAt)) };
    const list = by.get(eventId);
    if (list) list.push(tier);
    else by.set(eventId, [tier]);
  }
  return by;
}

/**
 * Places already taken, for a whole listing, in ONE grouped query.
 *
 * The same read `listEventsForAdmin` does and for the same reason — a count per
 * card would make /events the slowest page in Harbour — narrowed to the ids
 * actually on the page, because a public listing is a slice and the admin list
 * is everything.
 *
 * 🛑 CANCELLED TICKETS ARE NOT COUNTED. A cancelled booking frees its seat (the
 * row survives for the refund and audit trail), so counting it would leave an
 * event that filled up once reading as full for ever while places went spare.
 * Same rule as `ticketCountFor`, which is the check a booking is refused by —
 * these two must agree or the page and the server disagree about the same room.
 */
export async function bookedCountsForMany(eventIds: string[]): Promise<Map<string, number>> {
  if (eventIds.length === 0) return new Map();
  const rows = await db
    .select({ eventId: eventTickets.eventId, n: count(eventTickets.id) })
    .from(eventTickets)
    .where(and(inArray(eventTickets.eventId, eventIds), isNull(eventTickets.cancelledAt)))
    .groupBy(eventTickets.eventId);
  return new Map(rows.map((r) => [r.eventId, Number(r.n)]));
}

/**
 * Places taken per ticket type, for a whole listing, in ONE grouped query:
 * `bookedByTypeFor`'s count for every event on the page. A listing needs it
 * because a type's own "At most N places" can leave no place for a reader in a
 * room with forty (lib/event-waiting-list.ts `placeFor`), so a card must not
 * offer "Book" where the event's own panel offers "Email me if a place comes up".
 */
export async function bookedByTypeForMany(eventIds: string[]): Promise<Map<string, Record<string, number>>> {
  if (eventIds.length === 0) return new Map();
  const typeId = ticketTypeOf();
  const rows = await db
    .select({ eventId: eventTickets.eventId, typeId, n: count(eventTickets.id) })
    .from(eventTickets)
    .where(and(inArray(eventTickets.eventId, eventIds), isNull(eventTickets.cancelledAt)))
    .groupBy(eventTickets.eventId, typeId);
  const by = new Map<string, Record<string, number>>();
  for (const r of rows) {
    if (r.typeId == null) continue;
    const one = by.get(r.eventId) ?? {};
    one[r.typeId] = Number(r.n);
    by.set(r.eventId, one);
  }
  return by;
}

/** Tiers are the single pricing model — everything else derives:
 *  headline prices (cheapest per audience), member-only (all tiers members),
 *  bookable-at-all (any tiers).
 *
 * 🛑 A concession is not the public price. The headline pair reads "what anyone
 * pays / what a member pays", so the public half is the cheapest rate an
 * ordinary member of the public can book; a concession there would show members
 * paying more than the public. Concession tiers still sell and are listed in
 * full on the event page; they are excluded from THIS figure only.
 *
 * If every public tier is a concession there is no unrestricted public price,
 * and nothing would read as "members only", so it falls back to the cheapest
 * public tier of any kind.
 */
type DerivableTier = { pricePennies: number; audience: "public" | "members"; concession?: boolean; studentMembersOnly?: boolean; saleEndsOn?: string | null; saleEndsWeeksBefore?: number | null };

/**
 * 🛑 Nor is an early rate. The pair is STORED at save time and read for months
 * afterwards (the admin list, the reminder emails' "Cost" line), so a rate that
 * stops being sold would go on being quoted. Each half is the rate that lasts, a
 * type with no end, where the audience has one. What a reader can book TODAY,
 * early rate included, is quoted from the tiers (lib/event-price.ts).
 */
const lasting = <T extends DerivableTier>(ts: T[]): T[] => {
  const kept = ts.filter((t) => !hasSaleEnd(t));
  return kept.length ? kept : ts;
};

export function deriveFromTiers(tiers: DerivableTier[]): {
  publicPricePennies: number | null;
  memberPricePennies: number | null;
  memberOnly: boolean;
  bookingOpen: boolean;
} {
  const pubTiers = tiers.filter((t) => t.audience === "public");
  const open = lasting(pubTiers.filter((t) => !t.concession)).map((t) => t.pricePennies);
  const pub = open.length ? open : lasting(pubTiers).map((t) => t.pricePennies);
  // A student members' rate is not the member rate, as a concession is not the
  // public one: kept out unless it is the only members' rate there is.
  const memTiers = tiers.filter((t) => t.audience === "members");
  const memOpen = memTiers.filter((t) => !t.studentMembersOnly);
  const mem = lasting(memOpen.length ? memOpen : memTiers).map((t) => t.pricePennies);
  return {
    publicPricePennies: pub.length ? Math.min(...pub) : null,
    memberPricePennies: mem.length ? Math.min(...mem) : null,
    memberOnly: tiers.length > 0 && pubTiers.length === 0,
    bookingOpen: tiers.length > 0,
  };
}
