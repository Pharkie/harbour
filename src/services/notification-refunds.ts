import { and, eq } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { contributions, paymentDisputes } from "../db/schema/index.js";
import { pounds } from "../lib/format.js";
import type { NotificationRole } from "../lib/notifications.js";
import type { Actor } from "./authz.js";
import { notificationAccess } from "./notification-roles.js";
import { getStripe, isStripeConfigured } from "./stripe-client.js";
import { recordRefundAudit } from "./stripe-refunds.js";

export type NotificationRefundOutcome = "confirmed" | "pending" | "failed" | "not_attempted";

// The staff workflow has already claimed this notice before execute runs.
// A subscription or an email alone never identifies a refundable charge.
export async function notificationRefund(actor: Actor, detail: Record<string, unknown> | null, role: NotificationRole, tx: DbOrTx = db) {
  if (!actor?.id || actor.viaKey || !isStripeConfigured()) return null;
  const invoice = detail?.stripePaymentRef;
  const amount = detail?.paidPennies;
  if (typeof invoice !== "string" || !/^in_[A-Za-z0-9_]+$/.test(invoice)
    || typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0 || detail?.paidCurrency !== "gbp") return null;

  async function match(conn: DbOrTx, lock: boolean) {
    const query = conn.select().from(contributions).where(and(
      eq(contributions.type, "subscription"), eq(contributions.stripeInvoiceId, String(invoice)),
    ));
    const [row] = await (lock ? query.for("update") : query);
    const intent = row?.stripePaymentIntentId;
    if (!row || !intent || !/^pi_[A-Za-z0-9_]+$/.test(intent) || row.source !== "stripe"
      || row.status !== "succeeded" || row.currency !== "gbp" || row.amountPennies !== amount
      || row.refundedAt || row.stripeRefundId || row.refundAmountPennies != null || row.refundNote) return null;
    const shared = await conn.select({ id: contributions.id }).from(contributions)
      .where(eq(contributions.stripePaymentIntentId, intent)).limit(2);
    if (shared.length !== 1) return null;
    const [dispute] = await conn.select({ id: paymentDisputes.disputeId }).from(paymentDisputes)
      .where(eq(paymentDisputes.paymentIntentId, intent)).limit(1);
    return dispute ? null : { row, intent };
  }
  if (!(await notificationAccess(actor, tx)).roles.includes(role)) return null;
  const original = await match(tx, false);
  if (!original) return null;
  const { row, intent } = original;
  const marker = "Held membership payment — check refund status in Stripe.";
  return {
    amount: pounds(amount),
    async execute(): Promise<NotificationRefundOutcome> {
      // Only a single-row payment qualifies. Leave the amount untouched until
      // confirmation so a webhook can reconcile even after a lost response.
      const claimed = await db.transaction(async (conn) => {
        const current = await match(conn, true);
        if (current?.row.id !== row.id || current.intent !== intent) return false;
        if (!(await notificationAccess(actor, conn)).roles.includes(role)) return false;
        await conn.update(contributions).set({ refundNote: marker }).where(eq(contributions.id, row.id));
        return true;
      });
      if (!claimed) return "not_attempted";
      const release = async () => {
        await db.update(contributions).set({ refundNote: null }).where(and(
          eq(contributions.id, row.id), eq(contributions.status, "succeeded"), eq(contributions.refundNote, marker),
        ));
        return "failed" as const;
      };
      let refund;
      try {
        refund = await getStripe().refunds.create(
          { payment_intent: intent, amount },
          { idempotencyKey: `harbour-refund-${row.id}` },
        );
      } catch (error) {
        // Explicit rejections are different from lost replies and provider errors.
        const type = (error as { type?: string } | null)?.type;
        if (type === "StripeInvalidRequestError" || type === "StripeCardError") return release();
        return "pending";
      }
      if (refund.status === "failed" || refund.status === "canceled") return release();
      if (refund.status !== "succeeded" || refund.amount !== amount || refund.currency !== "gbp"
        || refund.payment_intent !== intent || !refund.id) return "pending";
      const [changed] = await db.update(contributions).set({
        status: "refunded", refundAmountPennies: amount, refundedAt: new Date(), stripeRefundId: refund.id, refundNote: null,
      }).where(and(eq(contributions.id, row.id), eq(contributions.status, "succeeded"),
        eq(contributions.refundNote, marker))).returning({ id: contributions.id });
      if (changed) await recordRefundAudit(row, amount, refund.id, { actor, note: "Held membership payment" });
      return "confirmed";
    },
  };
}
