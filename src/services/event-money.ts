import { and, eq, isNotNull, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { forKey } from "../lib/api-key-grants.js";
import { contributions, eventRecordingTickets, eventTickets, events, members } from "../db/schema/index.js";
import { refundOwedReason, type EventMoney, type EventPayment } from "../lib/event-money.js";
import { UUID_RE } from "../lib/ids.js";
import { refundStateOf } from "../lib/refund-state.js";
import { type Actor } from "./authz.js";
import { assertEventAccess } from "./event-access.js";
import { bookedByTypeFor } from "./events.js";
import { lineHasSeat, wpPlacesFor } from "./wp-event-places.js";
import { nameOf } from "../lib/member-name.js";

// ONE EVENT'S MONEY: the two totals and the ledger under them in the record's
// rail (design §101, kept by §147: the rail is At a glance, then Money).
//
// 🛑 THE EVENT KEEPS A LEDGER, UNLIKE THE MEMBER RECORD (§128): the money list
// takes `?member=` and `?kind=` but no `?event=`, so on an event the totals
// lead nowhere and the ledger is the only place this money is stated. If the
// money list grows an event filter, reconsider.
//
// 🛑 TWO SOURCES, ONE LIST, AND THE JOIN IS NOT THE SAME ON BOTH SIDES. A ticket
// points at its contribution by FOREIGN KEY (`event_tickets.contribution_id`). A
// donation taken alongside a ticket has no ticket of its own (booking writes
// them as separate contributions, because Gift Aid can be claimed on the gift
// and never on the seat, schema/billing.ts), so it is found through
// `metadata->>'eventId'`. Query one way only and the total is plausible and
// wrong.
//
// A ticket WordPress sold is the third: the payments import brings the money
// and never the place (docs/migration/wp-payments-import.md), so no seat points
// at it and it too is found by `metadata->>'eventId'`. Only an imported row
// (`wpItemId`) is read that way: Harbour's own ticket rows carry the same key
// and are already counted through their seats.

// The two shapes live in client-safe `lib/` and are re-exported here, so the
// admin island and this service read one definition (docs/conventions.md).
export type { EventMoney, EventPayment } from "../lib/event-money.js";

const EMPTY: EventMoney = { booked: 0, bookedByType: {}, wpPlaces: 0, capacity: null, takenPennies: 0, donatedPennies: 0, payments: [] };

/**
 * What this event has taken, and from whom. Events (read).
 *
 * 🛑 `takenPennies` IS NET OF REFUNDS AND THE LEDGER IS NOT. The total answers
 * "what has this event actually brought in", which is the question the office
 * asks of a cancelled booking; the rows keep their original amount and carry the
 * refund beside it, because a ledger that quietly rewrote a £45 row to £0 would
 * lose the fact that £45 was once taken. Same reasoning as the money list.
 */
export async function getEventMoney(actor: Actor, eventId: string): Promise<EventMoney> {
  if (!UUID_RE.test(eventId)) return EMPTY;
  await assertEventAccess(actor, eventId, "read");

  const [ev] = await db.select({ capacity: events.capacity }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!ev) return EMPTY;

  const [{ booked = 0 } = {}] = await db
    .select({ booked: sql<number>`count(*)::int` })
    .from(eventTickets)
    .where(and(eq(eventTickets.eventId, eventId), sql`${eventTickets.cancelledAt} is null`));
  // Per type, by the type's id, so a renamed type keeps its places. The same
  // count `bookEvent` refuses a type's "At most N places" on (services/events.ts).
  const bookedByType = await bookedByTypeFor(eventId);

  // The tickets, by foreign key: ONE ROW PER PAYMENT, not per seat. A booking
  // of several places (an older one: `bookEvent` takes one) is one contribution
  // with a seat each pointing at it, so a plain join would count the payment
  // once per seat. The booker's own seat names the row: the one the payment's
  // person is in, since a place booked for somebody else is theirs and carries
  // their email too.
  const ticketRows = await db
    .selectDistinctOn([contributions.id], {
      id: contributions.id,
      createdAt: contributions.createdAt,
      amountPennies: contributions.amountPennies,
      refundAmountPennies: contributions.refundAmountPennies,
      refundedAt: contributions.refundedAt,
      refundNote: contributions.refundNote,
      status: contributions.status,
      memberId: contributions.memberId,
      attendeeName: eventTickets.attendeeName,
      memberFullName: members.fullName,
      memberFirst: members.firstName,
      memberLast: members.lastName,
    })
    .from(eventTickets)
    .innerJoin(contributions, eq(contributions.id, eventTickets.contributionId))
    .leftJoin(members, eq(members.id, contributions.memberId))
    .where(and(eq(eventTickets.eventId, eventId), isNotNull(eventTickets.contributionId)))
    .orderBy(contributions.id, sql`${eventTickets.memberId} is distinct from ${contributions.memberId}`, eventTickets.createdAt);

  // A bought recording (services/event-recording-sales.ts) is money for this
  // event and no place, so it is read through its own table: in the ledger and
  // the total, never in `booked`.
  const recordingRows = await db
    .select({
      id: contributions.id,
      createdAt: contributions.createdAt,
      amountPennies: contributions.amountPennies,
      refundAmountPennies: contributions.refundAmountPennies,
      refundedAt: contributions.refundedAt,
      refundNote: contributions.refundNote,
      status: contributions.status,
      memberId: contributions.memberId,
      memberFullName: members.fullName,
      memberFirst: members.firstName,
      memberLast: members.lastName,
    })
    .from(eventRecordingTickets)
    .innerJoin(contributions, eq(contributions.id, eventRecordingTickets.contributionId))
    .leftJoin(members, eq(members.id, contributions.memberId))
    .where(eq(eventRecordingTickets.eventId, eventId));

  // WordPress's tickets, by metadata: one row per line WooCommerce sold.
  const importedTicketRows = await db
    .select({
      id: contributions.id,
      createdAt: contributions.createdAt,
      amountPennies: contributions.amountPennies,
      refundAmountPennies: contributions.refundAmountPennies,
      refundedAt: contributions.refundedAt,
      refundNote: contributions.refundNote,
      status: contributions.status,
      memberId: contributions.memberId,
      payerName: sql<string | null>`${contributions.metadata}->>'donorName'`,
      memberFullName: members.fullName,
      memberFirst: members.firstName,
      memberLast: members.lastName,
    })
    .from(contributions)
    .leftJoin(members, eq(members.id, contributions.memberId))
    .where(
      and(
        eq(contributions.type, "event_ticket"),
        sql`${contributions.metadata}->>'eventId' = ${eventId}`,
        sql`${contributions.metadata}->>'wpItemId' is not null`,
        // A line the import gave a seat is already above, through that seat.
        sql`not ${lineHasSeat}`,
      ),
    );

  // The donations, by metadata. `->>` gives text, which is what the id is.
  const donationRows = await db
    .select({
      id: contributions.id,
      createdAt: contributions.createdAt,
      amountPennies: contributions.amountPennies,
      refundAmountPennies: contributions.refundAmountPennies,
      refundedAt: contributions.refundedAt,
      refundNote: contributions.refundNote,
      status: contributions.status,
      memberId: contributions.memberId,
      memberFullName: members.fullName,
      memberFirst: members.firstName,
      memberLast: members.lastName,
    })
    .from(contributions)
    .leftJoin(members, eq(members.id, contributions.memberId))
    .where(and(eq(contributions.type, "donation"), sql`${contributions.metadata}->>'eventId' = ${eventId}`));

  const name = (r: { memberFullName: string | null; memberFirst: string | null; memberLast: string | null }, fallback?: string | null) =>
    nameOf({ fullName: r.memberFullName, firstName: r.memberFirst, lastName: r.memberLast }) || fallback || "Guest";

  const owed = (r: { refundNote: string | null; status: string }) => {
    const refundOwed = r.refundNote != null && r.status === "succeeded";
    return { refundOwed, refundReason: refundOwed ? refundOwedReason(r.refundNote) : null };
  };

  // THE AMOUNT FIRST, the claim only as a fallback, so a PARTIAL refund shows.
  // A dashboard refund split across the lines of one payment (`record_refund`
  // in services/stripe.ts) records the amount without claiming `refunded_at`,
  // because a partly-refunded line is not a refunded line. The fallback reads a
  // row with `refunded_at` and no amount as refunded in full.
  const payments: EventPayment[] = [
    ...ticketRows.map((r) => ({
      id: r.id,
      when: r.createdAt.toISOString(),
      kind: "ticket" as const,
      amountPennies: r.amountPennies,
      refundedPennies: r.refundAmountPennies ?? (r.refundedAt ? r.amountPennies : null),
      ...owed(r),
      refund: refundStateOf(r.refundNote, r.status),
      status: r.status,
      who: name(r, r.attendeeName),
      memberId: r.memberId,
    })),
    ...recordingRows.map((r) => ({
      id: r.id,
      when: r.createdAt.toISOString(),
      kind: "recording" as const,
      amountPennies: r.amountPennies,
      refundedPennies: r.refundAmountPennies ?? (r.refundedAt ? r.amountPennies : null),
      ...owed(r),
      refund: refundStateOf(r.refundNote, r.status),
      status: r.status,
      who: name(r),
      memberId: r.memberId,
    })),
    ...importedTicketRows.map((r) => ({
      id: r.id,
      when: r.createdAt.toISOString(),
      kind: "ticket" as const,
      amountPennies: r.amountPennies,
      refundedPennies: r.refundAmountPennies ?? (r.refundedAt ? r.amountPennies : null),
      ...owed(r),
      refund: refundStateOf(r.refundNote, r.status),
      status: r.status,
      who: name(r, r.payerName),
      memberId: r.memberId,
    })),
    ...donationRows.map((r) => ({
      id: r.id,
      when: r.createdAt.toISOString(),
      kind: "donation" as const,
      amountPennies: r.amountPennies,
      refundedPennies: r.refundAmountPennies ?? (r.refundedAt ? r.amountPennies : null),
      ...owed(r),
      refund: refundStateOf(r.refundNote, r.status),
      status: r.status,
      who: name(r),
      memberId: r.memberId,
    })),
  ].sort((a, b) => b.when.localeCompare(a.when));

  // Only what actually cleared counts toward a total. A pending or failed row is
  // in the ledger, because staff chasing a payment need to see it, and out of the
  // figure, because it is not money the Society has.
  const net = (p: EventPayment) => (p.status === "succeeded" ? p.amountPennies - (p.refundedPennies ?? 0) : 0);

  return {
    booked: Number(booked),
    bookedByType,
    wpPlaces: await wpPlacesFor(eventId),
    capacity: ev.capacity,
    takenPennies: payments.reduce((sum, p) => sum + net(p), 0),
    donatedPennies: payments.filter((p) => p.kind === "donation").reduce((sum, p) => sum + net(p), 0),
    // A key reads who paid under Name and email (`forKey`); the totals stand.
    payments: forKey(actor, payments, { basic: ["who"] }),
  };
}
