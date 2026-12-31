/** What staff read after cancelling a booking or an event, about the money. An
 *  unconfirmed refund is never called failed: it may have been made, and
 *  refunding it again would pay twice. */

export function bookingCancelledNotice(r: { refunded?: boolean; refundFailed?: boolean; refundUnconfirmed?: boolean }): string {
  if (r.refundUnconfirmed) return "Cancelled. Stripe hasn’t confirmed the refund yet. Check the payment in Stripe before refunding it.";
  if (r.refundFailed) return "Cancelled, but the REFUND FAILED — refund this in Stripe.";
  return r.refunded ? "Cancelled and refunded." : "Cancelled. (Nothing to refund.)";
}

export function eventCancelledNotice(d: { notified?: number; refunded?: number; refundFailures?: number; refundsUnconfirmed?: number }): string {
  const failed = d.refundFailures ?? 0;
  const unsure = d.refundsUnconfirmed ?? 0;
  return (
    `Event cancelled. ${d.notified ?? 0} attendee${d.notified === 1 ? "" : "s"} emailed, ${d.refunded ?? 0} refunded.` +
    // Lead with any refund FAILURES — those are the ones needing a human.
    (failed > 0 ? ` ${failed} REFUND${failed === 1 ? "" : "S"} FAILED — refund manually in Stripe.` : "") +
    (unsure > 0 ? ` Stripe hasn’t confirmed ${unsure} refund${unsure === 1 ? "" : "s"} yet. Check ${unsure === 1 ? "that payment" : "those payments"} in Stripe before refunding ${unsure === 1 ? "it" : "them"}.` : "")
  );
}
