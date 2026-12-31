import type { RefundState } from "./refund-state.js";

// The shape of one event's money, shared by the service that builds it and the
// admin island that draws it.
//
// 🛑 IT LIVES IN `lib/`, NOT IN THE SERVICE: `src/admin/**` is the client bundle
// and must not import `src/services/**`. A type-only import would erase at
// build time until somebody added a value to the same module, and then the
// admin bundle would pull in the database client. The service re-exports this;
// the island imports the same file (docs/conventions.md).

export type EventPayment = {
  id: string;
  /** ISO. The ledger is newest first. */
  when: string;
  /** What was bought. A recording sold (services/event-recording-sales.ts) is its own kind: no place, so not a ticket. A ticket and the donation invited alongside it are separate
   *  contributions, because Gift Aid can be claimed on the gift and never on the
   *  seat (db/schema/billing.ts). */
  kind: "ticket" | "donation" | "recording";
  amountPennies: number;
  /** Set on a refunded row. The ledger STATES it rather than netting it away. */
  refundedPennies: number | null;
  /** A refund that is owed or failed and still needs doing by hand: Stripe
   *  refused it, or the payment was one Stripe cannot reverse. The same flag
   *  Reports → Sales counts (`refund_note` on a payment still succeeded). */
  refundOwed: boolean;
  /** Which of the three, for the row's status (lib/refund-state.ts). */
  refund: RefundState | null;
  /** Why it is owed, for the screen (`refundOwedReason`). */
  refundReason: string | null;
  status: string;
  who: string;
  memberId: string | null;
};

/**
 * `refund_note` in words for the office. Only the notes Harbour writes itself
 * (services/stripe-refunds.ts) are read: an older row can hold a reason somebody
 * typed, and that is never shown. Stripe's ids are taken out of its message, and
 * a message still carrying a code, a key or a database query is dropped.
 */
export function refundOwedReason(note: string | null): string | null {
  if (!note) return null;
  if (note.startsWith("Refund owed — this payment was recorded by the office")) return "Paid to the office, so Stripe can't refund it.";
  if (note.startsWith("Refund owed — Stripe was not configured")) return "Stripe wasn't set up when this was cancelled.";
  if (!note.startsWith("Refund FAILED — needs manual attention in Stripe.")) return null;
  const said = note.slice(note.indexOf("Stripe.") + "Stripe.".length).replace(/:?\s*'?\b(?:ch|pi|py|re|pyr|in|cus|acct|sub)_[A-Za-z0-9]+'?/g, "").trim();
  if (!said || said === "refund failed" || /_|API key|^Failed query/i.test(said)) return "The refund failed in Stripe.";
  return `Refund failed: ${said}`;
}

export type EventMoney = {
  /** Live tickets — a cancelled seat is not "booked". */
  booked: number;
  /** The same, per ticket type, keyed by the type's ID: each type's "N of M
   *  left" on the Tickets tab. Read it with `typeBooked` (lib/event-capacity.ts). */
  bookedByType: Record<string, number>;
  /** Places WordPress sold, which have no seat and nobody to email
   *  (services/wp-event-places.ts). Counted in the Booked total and the Places
   *  row, never in `booked`, which the attendee email and the Tickets tab read. */
  wpPlaces: number;
  capacity: number | null;
  /** Succeeded, NET of refunds. The figure on the Taken total. */
  takenPennies: number;
  /** Of that, the donations invited alongside a ticket. */
  donatedPennies: number;
  payments: EventPayment[];
};
