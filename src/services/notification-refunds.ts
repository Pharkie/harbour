import { and, eq } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { contributions, paymentDisputes } from "../db/schema/index.js";
import { pounds } from "../lib/format.js";
import type { NotificationRole } from "../lib/notifications.js";
import type { Actor } from "./authz.js";
import { notificationAccess } from "./notification-roles.js";
import { isStripeConfigured } from "./stripe-client.js";
import { refundContribution } from "./stripe-refunds.js";

export type NotificationRefundOutcome = "confirmed" | "pending" | "failed" | "not_attempted";

// The staff workflow has already claimed this notice before execute runs.
// A subscription or an email alone never identifies a refundable charge.
export async function notificationRefund(actor: Actor, detail: Record<string, unknown> | null, role: NotificationRole, tx: DbOrTx = db) {
  if (!actor?.id || actor.viaKey || !isStripeConfigured()) return null;
  const invoice = detail?.stripePaymentRef;
  const amount = detail?.paidPennies;
  if (typeof invoice !== "string" || !/^in_[A-Za-z0-9_]+$/.test(invoice)
    || typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0 || detail?.paidCurrency !== "gbp") return null;

  async function match(conn: DbOrTx) {
    const query = conn.select().from(contributions).where(and(
      eq(contributions.type, "subscription"), eq(contributions.stripeInvoiceId, String(invoice)),
    ));
    const [row] = await query;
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
  const original = await match(tx);
  if (!original) return null;
  const { row, intent } = original;
  return {
    amount: pounds(amount),
    async execute(): Promise<NotificationRefundOutcome> {
      // Read again: a dispute, a second row or a refund since rules it out.
      // `refundContribution` holds the claim, so it is sent once.
      const current = await match(db);
      if (current?.row.id !== row.id || current.intent !== intent) return "not_attempted";
      if (!(await notificationAccess(actor, db)).roles.includes(role)) return "not_attempted";
      const refund = await refundContribution(row.id, { actor, note: "Held membership payment", amountPennies: amount });
      if (refund.ok) return refund.refunded ? "confirmed" : "not_attempted";
      return refund.reason === "unconfirmed" ? "pending" : "failed";
    },
  };
}
