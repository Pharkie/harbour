import { and, eq, inArray, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { auditLog, contributions, members, membershipTiers } from "../db/schema/index.js";
import { contributionLabel } from "../lib/contributions.js";
import { UUID_RE } from "../lib/ids.js";
import { nameOf } from "../lib/member-name.js";

import { recordAuditIn } from "./audit.js";
import { claimHeldPaymentNoticeIn, sendRoleAlert } from "./stripe-held-payment-notice.js";

// ── Settlement: does the money match what was owed? ─────────────────────────
// A signed `checkout.session.completed` proves Stripe sent it, not that the
// Session is one Harbour opened for the amount on the row it names. This is
// the comparison the applier makes before it settles; a mismatch is refused
// and filed for the office (`payment.amount_mismatch`), and the row is left as
// it was.
//
// Every Session Harbour opens charges exactly the row's `amountPennies`, or the
// sum of the rows a combined Checkout carries, or the tier's price: one
// quantity, no discount, no tax, no adjustable amount (docs in the PR that
// added this list each kind). A donation's amount is the payer's, typed
// BEFORE Checkout and stored on the row, so it matches too.

type Expected = { pennies: number; currency: string };
type Paid = { amountTotalPennies?: number | null; currency?: string | null };

/** Equal amount and currency. A Session that reported no amount cannot be
 *  verified, so it is a mismatch. */
export function matchesWhatWasOwed(expected: Expected | null, paid: Paid): boolean {
  if (!expected) return false;
  if (typeof paid.amountTotalPennies !== "number" || paid.amountTotalPennies !== expected.pennies) return false;
  return (paid.currency ?? "").toLowerCase() === expected.currency.toLowerCase();
}

/**
 * What the contributions a Checkout carries add up to, or null when one of them
 * is missing (released since, or never ours) or they differ in currency.
 * `exists` is false when the primary row is not there at all: nothing to settle
 * and nothing to compare, as before.
 */
export async function contributionsOwed(ids: string[]): Promise<{ exists: boolean; owed: Expected | null; memberId: string | null; purpose: string }> {
  const rows = await db
    .select({ id: contributions.id, amountPennies: contributions.amountPennies, currency: contributions.currency, memberId: contributions.memberId, type: contributions.type })
    .from(contributions)
    .where(inArray(contributions.id, ids));
  const primary = rows.find((r) => r.id === ids[0]);
  if (!primary) return { exists: false, owed: null, memberId: null, purpose: "Payment" };
  const sameCurrency = rows.every((r) => r.currency.toLowerCase() === primary.currency.toLowerCase());
  const owed = rows.length === new Set(ids).size && sameCurrency ? { pennies: rows.reduce((n, r) => n + r.amountPennies, 0), currency: primary.currency } : null;
  return { exists: true, owed, memberId: primary.memberId, purpose: [...new Set(rows.map((row) => contributionLabel(row.type)))].join(" and ") };
}

/** The tier's price, or null when the tier does not exist. */
export async function tierOwed(tierId: string | null): Promise<Expected | null> {
  if (!tierId) return null;
  const [t] = await db.select({ pricePennies: membershipTiers.pricePennies, currency: membershipTiers.currency }).from(membershipTiers).where(eq(membershipTiers.id, tierId)).limit(1);
  return t ? { pennies: t.pricePennies, currency: t.currency } : null;
}

/**
 * Refuse: log at error level and file `payment.amount_mismatch` where the
 * office reads payments, naming only the Stripe and Harbour identifiers needed
 * to reconcile (the payment is real; the office decides, in Stripe, whether to
 * refund it).
 */
export async function fileAmountMismatch(input: {
  effect: string;
  purpose: string;
  memberId: string | null;
  expected: Expected | null;
  paid: Paid;
  ref: Record<string, string | null | undefined>;
}): Promise<void> {
  let subjectLabel: string | null = null;
  let subjectId: string | null = null;
  if (input.memberId && UUID_RE.test(input.memberId)) {
    const [m] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(eq(members.id, input.memberId)).limit(1);
    subjectLabel = m ? nameOf(m) : null;
    if (m) subjectId = input.memberId;
  }
  // ONCE PER PAYMENT: the webhook, the return-page claim and the daily sweeps
  // all see the same refused payment, usually within the same second. Keyed on
  // the payment intent or subscription, else the contribution. The advisory lock
  // (held to the end of the transaction, no migration needed) makes the
  // look-then-file atomic, so two concurrent refusals cannot both file.
  const [key, value] = (["paymentIntentId", "subscriptionId", "contributionId"] as const).map((k) => [k, input.ref[k]] as const).find(([, v]) => v != null) ?? [null, null];
  const stripePaymentRef = input.ref.paymentIntentId ?? input.ref.invoiceId ?? input.ref.subscriptionId ?? null;
  const result = await db.transaction(async (tx) => {
    const notify = value && stripePaymentRef && (input.paid.amountTotalPennies ?? 0) > 0 ? await claimHeldPaymentNoticeIn(tx, value) : false;
    if (key && value) {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`payment.amount_mismatch:${key}:${value}`}))`);
      const [seen] = await tx
        .select({ id: auditLog.id })
        .from(auditLog)
        .where(and(eq(auditLog.action, "payment.amount_mismatch"), sql`${auditLog.detail}->>${key} = ${value}`))
        .limit(1);
      if (seen) return { filed: false, notify: false };
    }
    await recordAuditIn(tx, {
      actor: null,
      action: "payment.amount_mismatch",
      subjectId,
      subjectLabel,
      detail: {
        effect: input.effect,
        purpose: input.purpose,
        expectedPennies: input.expected?.pennies ?? null,
        expectedCurrency: input.expected?.currency ?? null,
        paidPennies: input.paid.amountTotalPennies ?? null,
        paidCurrency: input.paid.currency ?? null,
        ...Object.fromEntries(Object.entries(input.ref).filter(([, v]) => v != null)),
        stripePaymentRef,
        ...(notify ? { heldPaymentNoticeKey: value } : {}),
      },
    });
    return { filed: true, notify };
  });
  if (!result.filed) return;
  console.error("[stripe] settlement refused: the payment does not match what was owed. The Stripe payment is held and a refused subscription stays live; the office reconciles it from the audit trail.", { effect: input.effect, expected: input.expected, paid: input.paid, ...input.ref });
  if (result.notify) await sendRoleAlert("membership", "treasurer");
}
