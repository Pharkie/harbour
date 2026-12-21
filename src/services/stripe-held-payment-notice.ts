import { and, eq, sql } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { auditLog } from "../db/schema/index.js";
import { recordAudit, recordAuditIn } from "./audit.js";
import type { Settlement } from "./stripe-settlement-plan.js";
import { baseUrl } from "../lib/env.js";
import type { NotificationRole } from "../lib/notifications.js";
import { notificationMailbox } from "./notification-roles.js";
import { sendSystemEmail } from "./system-emails.js";

type Payment = { key: string; pennies: number | null | undefined; currency: string | null | undefined; ref: string };

/** The alert contains only a link to Harbour; the payment details stay there. */
export async function sendRoleAlert(...roles: NotificationRole[]): Promise<void> {
  await sendNotificationAlert("payment-held-office", roles);
}

export async function sendMandateRoleAlert(...roles: NotificationRole[]): Promise<void> {
  await sendNotificationAlert("merge-mandate-office", roles);
}

async function sendNotificationAlert(template: "payment-held-office" | "merge-mandate-office", roles: NotificationRole[]): Promise<void> {
  try {
    const addresses = await Promise.all(roles.map((role) => notificationMailbox(role)));
    const sent = new Set<string>();
    for (const to of addresses) {
      if (!to || sent.has(to.toLowerCase())) continue;
      sent.add(to.toLowerCase());
      try {
        const { result } = await sendSystemEmail(template, to, { ctaUrl: `${baseUrl()}/admin/notifications` });
        if (!result.ok) console.error("[stripe] staff notification not sent", result.reason);
      } catch (e) {
        console.error("[stripe] staff notification not sent", e);
      }
    }
  } catch (e) {
    console.error("[stripe] staff notification not sent", e);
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
  action: "membership.archived_payment" | "membership.superseded_mandate_payment" | "membership.missing_member_payment";
  subjectId: string | null;
  subjectLabel: string | null;
  detail: { effect: string } & Record<string, unknown>;
}, payment: Payment | null): Promise<void> {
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
    await recordAuditIn(tx, { ...entry, detail: { ...entry.detail, heldPaymentKey: paymentKey, paidPennies: payment.pennies ?? null, paidCurrency: payment.currency ?? null, stripePaymentRef: payment.ref, ...(claim ? { heldPaymentNoticeKey: paymentKey } : {}) } });
    return claim;
  });
  if (notify) await sendRoleAlert("membership", "treasurer");
}
