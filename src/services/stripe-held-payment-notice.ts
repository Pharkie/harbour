import { and, eq, sql } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { auditLog } from "../db/schema/index.js";
import { recordAudit, recordAuditIn } from "./audit.js";
import type { Settlement } from "./stripe-settlement-plan.js";
import { mailbox } from "../lib/org.js";
import { env } from "../lib/env.js";
import { classifyKeyMode } from "../lib/stripe-keys.js";
import { sendSystemEmail } from "./system-emails.js";

type Payment = { key: string; pennies: number | null | undefined; currency: string | null | undefined; ref: string };

/** Use the established membership mailbox, never the payer's address. The
 * dashboard link is constructed from a Stripe identifier, not supplied by a payer. */
export async function sendHeldPaymentNotice(reason: string, payer: string | null, purpose: string, payment: Payment): Promise<void> {
  try {
    const mode = classifyKeyMode(env("STRIPE_SECRET_KEY")) === "test" ? "/test" : "";
    const ref = payment.ref;
    const area = ref.startsWith("pi_") ? "payments" : ref.startsWith("in_") ? "invoices" : ref.startsWith("sub_") ? "subscriptions" : null;
    const ctaUrl = area ? `https://dashboard.stripe.com${mode}/${area}/${encodeURIComponent(ref)}` : null;
    const amount = payment.pennies == null ? "Amount not reported" : `${(payment.pennies / 100).toFixed(2)} ${payment.currency?.toUpperCase() ?? "(currency not reported)"}`;
    const { result } = await sendSystemEmail("payment-held-office", mailbox("membership"), {
      vars: { payer: payer || "a guest", amount, purpose, reason }, ctaUrl,
    });
    if (!result.ok) console.error("[stripe] held payment notice not sent", result.reason);
  } catch (e) {
    console.error("[stripe] held payment notice not sent", e);
  }
}

/** A status update or a setup session is not a new payment. The first paid
 * invoice and Checkout Session share the subscription key; later paid invoices
 * each have their own key. */
export function heldMembershipPayment(s: Extract<Settlement, { kind: "activate_membership" | "renew_membership" }>): Payment | null {
  if (s.kind === "activate_membership") return (s.amountTotalPennies ?? 0) > 0 ? { key: s.subscriptionId, pennies: s.amountTotalPennies, currency: s.currency, ref: s.invoiceId ?? s.subscriptionId } : null;
  if ((s.amountPaidPennies ?? 0) <= 0 || !s.invoiceId) return null;
  return { key: s.billingReason === "subscription_create" ? s.subscriptionId : s.invoiceId, pennies: s.amountPaidPennies, currency: s.currency, ref: s.invoiceId };
}

/** Claim the email across all refusal reasons while keeping the reasons' audit
 * records distinct. Every caller locks the same key before it files its audit. */
export async function claimHeldPaymentNoticeIn(tx: DbOrTx, key: string): Promise<boolean> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`stripe.held_payment:${key}`}))`);
  const [seen] = await tx.select({ id: auditLog.id }).from(auditLog)
    .where(sql`${auditLog.detail}->>'heldPaymentNoticeKey' = ${key}`).limit(1);
  return !seen;
}

/** The audit row is also the once-only notice claim. Any concurrent delivery
 * will see it after the transaction commits. Each refusal action and effect
 * has its own audit row. A filing failure must reach the caller so it can retry;
 * a failed notification must never change the decision to refuse settlement. */
export async function fileHeldMembershipPayment(input: {
  action: "membership.archived_payment" | "membership.superseded_mandate_payment";
  subjectId: string;
  subjectLabel: string | null;
  detail: { effect: string } & Record<string, unknown>;
}, payment: Payment | null, reason: string): Promise<void> {
  const entry = { ...input, actor: null };
  if (!payment) {
    await recordAudit(entry);
    return;
  }
  const paymentKey = payment.key;
  const notify = await db.transaction(async (tx) => {
    const claim = await claimHeldPaymentNoticeIn(tx, paymentKey);
    const [seen] = await tx.select({ id: auditLog.id }).from(auditLog)
      .where(and(
        eq(auditLog.action, input.action),
        sql`${auditLog.detail}->>'heldPaymentKey' = ${paymentKey}`,
        sql`${auditLog.detail}->>'effect' = ${input.detail.effect}`,
      )).limit(1);
    if (seen) return false;
    await recordAuditIn(tx, { ...entry, detail: { ...entry.detail, heldPaymentKey: paymentKey, paidPennies: payment.pennies, paidCurrency: payment.currency, stripePaymentRef: payment.ref, ...(claim ? { heldPaymentNoticeKey: paymentKey } : {}) } });
    return claim;
  });
  if (notify) await sendHeldPaymentNotice(reason, input.subjectLabel, "Membership", payment);
}
