/**
 * What a payment's refund note says, and what staff did about one by hand
 * (services/refund-settle.ts). Client-safe.
 */
export type RefundState = "owed" | "failed" | "unconfirmed";

/** ONE status for a payment: where its money stands now. Staff screens say
 *  these; the stored values are unchanged. */
export function paymentStatusLabel(status: string, refund: RefundState | null): string {
  if (refund) return refund === "unconfirmed" ? "Refund not confirmed" : "Refund owed";
  return PAYMENT_STATUS_LABEL[status] ?? status;
}

const PAYMENT_STATUS_LABEL: Record<string, string> = { succeeded: "Paid", pending: "Pending", failed: "Payment failed", refunded: "Refunded" };

export const PAYMENT_STATUS_TONE: Record<string, string> = {
  Paid: "tag-good",
  "Refund owed": "tag-bad",
  "Refund not confirmed": "tag-warn",
  Refunded: "",
  Pending: "tag-warn",
  "Payment failed": "tag-bad",
};

/** Stripe's `failure_reason` values that are the bank's or card's doing. */
const BANK_REASON = /\. (declined|expired_or_canceled_card|lost_or_stolen_card)$/;

/** In a few words, why a refund is waiting; only what Harbour knows. A note it
 *  did not write is given as written. */
export function refundWhy(note: string | null, status: string, metadata: Record<string, unknown> | null): string | null {
  const state = refundStateOf(note, status);
  if (!state || !note) return null;
  if (state === "unconfirmed") return metadata?.refundPending ? "Stripe is still processing it." : "No answer from Stripe.";
  if (state === "failed") {
    if (BANK_REASON.test(note)) return "The bank rejected it.";
    if (note.endsWith("Stripe never received it.")) return "Harbour couldn’t send it.";
    return /\. ([a-z_]+|Stripe: the refund .*)$/.test(note) ? "Stripe says it failed." : "Harbour couldn’t send it.";
  }
  if (note === "Refund owed") return null;
  if (note.startsWith("Refund owed — this payment was recorded by the office")) return "The office took this payment.";
  if (note.startsWith("Refund owed — Stripe was not configured")) return "Harbour couldn’t send it.";
  if (note.startsWith("Refund owed: paid twice")) return "Paid twice for one membership.";
  return note;
}

/** A note counts only on a payment still `succeeded` (Reports → Sales). */
export function refundStateOf(note: string | null, status: string): RefundState | null {
  if (!note || status !== "succeeded") return null;
  if (note.startsWith("Refund FAILED")) return "failed";
  if (note.startsWith("Refund unconfirmed")) return "unconfirmed";
  return "owed";
}

/** What the office did with it. It decides whether the money counts as returned. */
export type SettledOutcome = "refunded" | "not_due";

export const SETTLED_OUTCOME_LABEL: Record<SettledOutcome, string> = {
  refunded: "Refunded another way",
  not_due: "No refund due",
};

export const MAX_SETTLE_REASON = 400;

/** `metadata.refundSettledByHand`. `reason` goes when the payer is erased. */
export type RefundSettled = { at: string; by: string; outcome: SettledOutcome; reason?: string; pennies: number; claimed?: boolean };

const claimPennies = (metadata: Record<string, unknown> | null) => Object.values((metadata?.refundUnconfirmed ?? {}) as Record<string, number>).reduce((a, p) => a + p, 0);

/**
 * What a refund note is about, in pennies: `owed` not yet counted as returned,
 * and `claimed` counted already, with Stripe's answer unknown. A note with no
 * figure is about all that is left of the payment.
 */
export function outstandingRefund(c: { amountPennies: number; refundAmountPennies: number | null; metadata: Record<string, unknown> | null }, state: RefundState): { owed: number; claimed: number } {
  const left = Math.max(0, c.amountPennies - (c.refundAmountPennies ?? 0));
  const figure = c.metadata?.refundOwed;
  return { owed: Math.min(typeof figure === "number" ? figure : state === "unconfirmed" ? 0 : left, left), claimed: claimPennies(c.metadata) };
}

/** A note that never recorded its figure: staff say how much it was, up to
 *  what is left. */
export function amountEditable(c: { metadata: Record<string, unknown> | null }, state: RefundState): boolean {
  return state !== "unconfirmed" && typeof c.metadata?.refundOwed !== "number" && !claimPennies(c.metadata);
}
