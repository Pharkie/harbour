/**
 * The Stripe events Harbour acts on: the list the webhook endpoint must be
 * subscribed to.
 *
 * 🛑 AN EVENT HARBOUR HANDLES BUT THE ENDPOINT DOES NOT SEND FAILS SILENTLY: no
 * error, no log line, just data that never updates. So this is the one copy;
 * `tests/unit/stripe-events.test.ts` reads the real `planSettlement` source and
 * fails if the two sets differ, and docs/stripe-go-live.md §3 is the run-book.
 *
 * Client-safe (`src/lib/`, no imports) so `scripts/ops/stripe-check.ts` can read
 * it without pulling in the database client.
 */
export const HANDLED_WEBHOOK_EVENTS = [
  /** Settles a one-off payment (event ticket, journal purchase, donation, UKCP
   *  fee) and attaches guest purchases to an account; in subscription mode it
   *  activates the membership a join just paid for. */
  "checkout.session.completed",
  /** 🛑 WITHOUT IT AN ABANDONED CHECKOUT KEEPS ITS PLACES UNTIL THE DAILY SWEEP.
   *  A paid event place is held for 30 minutes before the buyer pays
   *  (lib/event-seat-hold.ts); this is Stripe saying the hold ran out unpaid,
   *  and it gives the places back. Every other expired Session is ignored. */
  "checkout.session.expired",
  /** Activates or renews a membership, rolls the renewal date forward, and
   *  enters the payment in the money ledger (one row per paid invoice). */
  "invoice.payment_succeeded",
  /** Flags the membership and emails the member to update their card. */
  "invoice.payment_failed",
  /** 🛑 THE ONLY WAY A STALLED RENEWAL DEALT WITH BY HAND GETS CLOSED OFF.
   *  Stripe: *"Voided invoices don't affect subscription status"*, and marking
   *  one uncollectible *"transitions the subscription to active"*, so no
   *  subscription event follows. Without these the member keeps "Confirm your
   *  renewal" pointing at an unpayable invoice, and every renewal and
   *  card-expiry reminder skips a member while that ask is set. */
  "invoice.voided",
  "invoice.marked_uncollectible",
  /** 🛑 AN OFF-SESSION renewal whose card issuer wants 3D Secure does not FAIL:
   *  Stripe leaves the invoice open with its PaymentIntent in `requires_action`
   *  and sends this instead. Records the ask and sends the member to the hosted
   *  invoice page, where the authentication happens. */
  "invoice.payment_action_required",
  /** Picks up auto-renewal being turned off or back on. */
  "customer.subscription.updated",
  /** Ends the membership. */
  "customer.subscription.deleted",
  /** Records refunds issued in the Stripe DASHBOARD, so the Sales report does
   *  not overstate income and the row leaves its "refund owed" flag. Also tells
   *  the payer (`payment-refunded`), since Stripe's own refund email is off;
   *  Harbour's own refunds are recognised and not told twice. */
  "charge.refunded",
  /** 🛑 WITHOUT THEM A REFUND STRIPE ACCEPTED AND LATER FAILED STAYS RECORDED AS
   *  MADE, and one still pending stays unconfirmed for good. `refund.failed`
   *  is the failure; `refund.updated` a cancellation or a pending one going
   *  through. */
  "refund.failed",
  "refund.updated",
  "charge.dispute.created",
  "charge.dispute.closed",
  /** 🛑 THE ONLY EVENT THAT REPORTS A CARD CHANGED IN THE PORTAL (*"Occurs when
   *  a customer adds a payment method"*,
   *  https://docs.stripe.com/customer-management/integrate-customer-portal);
   *  `customer.subscription.updated` does not cover payment methods. Carries the
   *  PaymentMethod itself, so the brand, last four and expiry arrive with it and
   *  the expiring-card reminder reads the current card. */
  "payment_method.attached",
  /** 🛑 WITHOUT IT THE EXPIRING-CARD EMAIL CRIES WOLF. Stripe asks the card
   *  networks for replacement details when an issuer reissues a card
   *  (docs/cut-over.md §5): *"These events include the card's new expiration
   *  date and last four digits, so you can update your own records as needed"*
   *  (https://docs.stripe.com/payments/cards/overview). */
  "payment_method.automatically_updated",
] as const;
