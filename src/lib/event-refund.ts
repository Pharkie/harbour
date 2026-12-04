// An event's refund policy: what a booker gets back if they cancel their OWN
// place. Staff can refund anyone at any time (services/events-cancel.ts), and
// when the Society cancels the event everyone is refunded in full; neither depends
// on this.
//
// Client-safe (no db/env): the editor, the booking panel, the confirmation email
// and the cancel service all read it.

import { CONTACT_TOPICS } from "./contact-topics.js";
import { londonDayKey, londonLocalToUtc, longDayKey, shiftDayKey } from "./format.js";

export const REFUND_POLICIES = ["none", "until_7_days", "until_30_days"] as const;
export type RefundPolicy = (typeof REFUND_POLICIES)[number];

export const isRefundPolicy = (s: unknown): s is RefundPolicy => typeof s === "string" && (REFUND_POLICIES as readonly string[]).includes(s);

/** The stored value as a policy: anything unknown is non-refundable. */
export const asRefundPolicy = (s: unknown): RefundPolicy => (isRefundPolicy(s) ? s : "none");

export const REFUND_POLICY_LABEL: Record<RefundPolicy, string> = {
  none: "Non-refundable",
  until_7_days: "Full refund until 7 days before",
  until_30_days: "Full refund until 30 days before",
};

const DAYS: Record<RefundPolicy, number> = { none: 0, until_7_days: 7, until_30_days: 30 };

/** Where someone who cannot cancel from an account asks: the contact page,
 *  with the events topic chosen. */
const EVENTS_TOPIC = CONTACT_TOPICS.find((t) => t.recipient === "events")?.label;
export const REFUND_CONTACT_HREF = EVENTS_TOPIC ? `/contact?topic=${encodeURIComponent(EVENTS_TOPIC)}` : "/contact";

/** The last London calendar day a full refund is open ("yyyy-MM-dd"), or null
 *  for a non-refundable event. Any value that is not a policy is none. */
export function refundLastDay(startsAt: Date | null | undefined, policy: unknown): string | null {
  const days = DAYS[asRefundPolicy(policy)] ?? 0;
  if (days === 0 || !startsAt || Number.isNaN(startsAt.getTime())) return null;
  return shiftDayKey(londonDayKey(startsAt), -days);
}

/**
 * The first instant a full refund is NO LONGER open (exclusive), or null for a
 * non-refundable event.
 *
 * 🛑 THE WINDOW RUNS TO THE END OF THE NAMED LONDON DAY. "7 days before" is
 * seven calendar days in London, and the panel and the email name that day
 * ("by 2 December"), so the whole of 2 December counts: the deadline is the
 * start of 3 December in London, whatever the event's start time and whether
 * or not the clocks changed between (it is not 168 hours).
 */
export function refundDeadline(startsAt: Date | null | undefined, policy: unknown): Date | null {
  const last = refundLastDay(startsAt, policy);
  return last ? londonLocalToUtc(`${shiftDayKey(last, 1)}T00:00`) : null;
}

/** Does cancelling at `now` get a full refund under this policy? */
export function refundOpen(startsAt: Date | null | undefined, policy: unknown, now: Date = new Date()): boolean {
  const deadline = refundDeadline(startsAt, policy);
  return deadline != null && now.getTime() < deadline.getTime();
}

/** The open window's last day in words ("2 December 2026"), or null when no
 *  refund is open at `now`. */
function openUntil(startsAt: Date | null | undefined, policy: unknown, now: Date): string | null {
  const last = refundLastDay(startsAt, policy);
  return last && refundOpen(startsAt, policy, now) ? longDayKey(last) : null;
}

/**
 * The booking panel's line for a paid event. `askToCancel` is true where the
 * reader could not cancel from an account (signed out: a guest's booking has
 * no login), and the panel then adds a link to ask. After the window, the
 * event reads as any non-refundable one.
 */
export function refundPanel(startsAt: Date | null | undefined, policy: unknown, o: { now?: Date; selfCancel: boolean }): { line: string; askToCancel: boolean } {
  const until = openUntil(startsAt, policy, o.now ?? new Date());
  if (!until) return { line: "Bookings are non-refundable.", askToCancel: false };
  return { line: `Full refund if you cancel by ${until}.`, askToCancel: !o.selfCancel };
}

const WE_CANCEL = "If we cancel the event, we’ll refund your booking in full.";

/**
 * The confirmation email's refund sentences for a paid place, as at `now` (the
 * send). `selfCancel`: the booker can sign in AND holds the place they paid
 * for, so /account offers them the button; anyone else is told where to ask.
 * A policy left out, or one that is not a policy, is non-refundable.
 */
export function refundEmailLine(o: { startsAt?: Date | null; refundPolicy?: unknown; now?: Date; selfCancel?: boolean; contactUrl?: string }): string {
  const until = openUntil(o.startsAt, o.refundPolicy, o.now ?? new Date());
  if (!until) return `${WE_CANCEL} Otherwise bookings are non-refundable.`;
  if (o.selfCancel) return `Cancel from your account by ${until} for a full refund. ${WE_CANCEL}`;
  const ask = o.contactUrl ? ` To cancel, write to us at ${o.contactUrl}.` : " To cancel, write to us.";
  return `Full refund if you cancel by ${until}.${ask} ${WE_CANCEL}`;
}

/** What cancelling one place of a payment gives back (services/events-cancel.ts
 *  `seatShare`, which explains the rule), pure, with `ticketId` taken as cancelled whether or not
 *  it is yet: /account asks it BEFORE the cancel, for the amount on the button,
 *  and the cancel AFTER, for the refund, and they must agree. */
export function seatShareOf(
  seats: { id: string; cancelledAt: Date | null; pricePennies: number | null }[],
  ticketId: string,
  c: { amountPennies: number; compPlaces: number },
): { refundPennies: number | undefined; nothingLeft: boolean } {
  const nothingLeft = seats.every((seat) => seat.id === ticketId || seat.cancelledAt != null);
  if (seats.length <= 1 || nothingLeft) return { refundPennies: undefined, nothingLeft };
  const own = seats.find((seat) => seat.id === ticketId)?.pricePennies;
  if (own != null) return { refundPennies: own, nothingLeft };
  const paidPlaces = seats.length - c.compPlaces;
  return { refundPennies: paidPlaces > 0 ? Math.floor(c.amountPennies / paidPlaces) : 0, nothingLeft };
}
