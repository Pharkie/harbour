/**
 * How long a paid event place is held while its buyer is on Stripe's page.
 *
 * 🛑 THE PLACE IS TAKEN BEFORE ANYBODY PAYS, AND THIS IS WHAT GIVES IT BACK.
 * `bookEvent` writes the seats and their `pending` money before the buyer is
 * sent to Checkout, because the Session is built FROM those rows, and
 * `ticketCountFor` counts every seat that is not cancelled. Without a hold an
 * abandoned checkout would take a place for good.
 *
 * A paid place is HELD FOR 30 MINUTES. Stripe's page shows one fixed line
 * saying until when, in UK time. No countdown and no timer on Harbour's side:
 * Stripe's own expiry is the clock. The Session is created with `expires_at`,
 * Stripe sends `checkout.session.expired` when it passes, and
 * services/event-seat-hold.ts releases the booking.
 *
 * ONLY EVENT TICKETS. A membership join, a journal purchase, a donation or a
 * UKCP fee holds nothing anybody else is waiting for, so their Sessions keep
 * Stripe's 24-hour default.
 *
 * Client-safe and pure, so the time arithmetic is unit-tested across a clock
 * change without Stripe or a database.
 */
import { londonTime } from "./format.js";

/** The hold. Also Stripe's floor: `expires_at` "must be between 30 minutes
 *  and 24 hours after the current time"
 *  (docs.stripe.com/payments/checkout/managing-limited-inventory). */
export const EVENT_SEAT_HOLD_MINUTES = 30;

const MINUTE = 60_000;

/**
 * When a Checkout Session opened at `now` stops holding its places.
 *
 * 🛑 NEVER EXACTLY 30 MINUTES, because Stripe measures from ITS clock at the
 * moment it creates the Session, which is later than ours by however long the
 * request took. `now + 1800 s` arrives a few hundred milliseconds under the
 * floor and Stripe refuses the Session — and a refused Session is not a small
 * failure here: the booking route releases the booking and tells the person
 * payment could not be started, so EVERY paid booking would fail.
 *
 * So one extra minute of margin, then rounded UP to a whole minute. The round
 * makes the line on Stripe's page exact rather than approximately true: "held
 * until 14:32" expires at 14:32:00, not at 14:32:47. The hold is therefore
 * between 31 and 32 minutes, and the buyer is told the minute it ends.
 */
export function seatHoldExpiresAt(now: Date = new Date()): Date {
  const earliest = now.getTime() + (EVENT_SEAT_HOLD_MINUTES + 1) * MINUTE;
  return new Date(Math.ceil(earliest / MINUTE) * MINUTE);
}

/**
 * The line Stripe shows beside its pay button (`custom_text.submit`), with the
 * real UK-local time in 24-hour HH:MM: BST in summer, GMT in winter, whatever
 * the server's own zone.
 */
export function seatHeldLine(expiresAt: Date): string {
  return `Your place is held until ${londonTime(expiresAt)}`;
}

/**
 * How long after its hold ends a still-`pending` booking is left for the
 * webhook before the daily sweep looks at it.
 *
 * The webhook is the normal route: Stripe sends `checkout.session.expired`
 * within minutes of the hold ending. The sweep exists for the delivery that
 * never arrives (an endpoint not yet subscribed, or down for longer than
 * Stripe's retries), so it waits long enough that it is never racing the
 * webhook for the same booking — and it asks Stripe before it releases
 * anything, so the margin is courtesy rather than the safety.
 */
export const SEAT_HOLD_SWEEP_MARGIN_MINUTES = 120;

/**
 * A `pending` event booking with NO Checkout Session recorded against it is
 * released only after this many days.
 *
 * Harbour records the Session id on the ticket's money as it opens the Session
 * (services/stripe.ts); a booking without one had that write fail after Stripe
 * answered. The sweep cannot ask Stripe whether it was paid, so
 * it waits until no payment could still arrive: a Session lives at most 24
 * hours, and Stripe retries a webhook delivery for up to three days. Seven days
 * is past both with room to spare, and is the same grace the abandoned-join
 * sweep gives a `pending` membership.
 */
export const SEAT_HOLD_UNTRACKED_DAYS = 7;
