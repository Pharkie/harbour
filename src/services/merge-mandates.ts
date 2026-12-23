import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { auditLog, memberships } from "../db/schema/index.js";
import { recordAuditIn } from "./audit.js";
import { liveMembership } from "./membership-check.js";
import { cancelOneMandate } from "./stripe-mandates.js";
import { isStripeConfigured } from "./stripe-client.js";
import { sendMandateRoleAlert } from "./stripe-held-payment-notice.js";

// The merge's audit entry is also its durable cancellation request. Attempts
// are append-only. A crash after Stripe cancelled but before commit leaves the
// request pending; the next attempt retrieves the subscription first.
const QUEUED = "membership.merge_mandate_queued";
const ATTEMPT_ACTIONS = ["membership.merge_mandate_retrying", "membership.merge_mandate_protected", "membership.old_mandate_cancelled", "membership.old_mandate_not_cancelled"];
const RETRY_MS = [0, 60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000];

export async function queueMergeMandate(tx: DbOrTx, memberId: string, subscriptionId: string): Promise<string> {
  const id = await recordAuditIn(tx, { actor: null, action: "membership.merge_mandate_queued", subjectId: memberId, detail: { subscriptionId } });
  if (!id) throw new Error("Merge mandate cancellation was not recorded");
  return id;
}

/** The request row is locked only by attempts, so the cron and the immediate
 * attempt cannot both cancel it. Never hold the merge's transaction open for
 * Stripe; all the cancellation work runs after the merge commits. */
export async function attemptMergeMandate(jobId: string, now = new Date()): Promise<void> {
  const notify = await db.transaction(async (tx) => {
    const [job] = await tx.select().from(auditLog).where(and(eq(auditLog.id, jobId), eq(auditLog.action, QUEUED)))
      .for("update", { skipLocked: true });
    const subscriptionId = job?.detail?.subscriptionId;
    if (!job || typeof subscriptionId !== "string") return false;
    const attempts = await tx.select().from(auditLog).where(and(
      job.subjectId ? eq(auditLog.subjectId, job.subjectId) : isNull(auditLog.subjectId),
      inArray(auditLog.action, ATTEMPT_ACTIONS), sql`${auditLog.detail}->>'mergeMandateJobId' = ${jobId}`,
    ))
      .orderBy(sql`${auditLog.createdAt} desc, ${auditLog.id} desc`);
    if (attempts.some((attempt) => attempt.detail?.terminal === true) || attempts.length >= RETRY_MS.length) return false;
    if (attempts[0] && now.getTime() - attempts[0].createdAt.getTime() < RETRY_MS[attempts.length]!) return false;

    const outcome = isStripeConfigured() ? await cancelOneMandate(subscriptionId, undefined, async () => {
      // Recheck AFTER retrieval, immediately before cancellation. Lock any row
      // that still carries the id, including a row moved by a later merge.
      const rows = await tx.select({ live: sql<boolean>`coalesce(${liveMembership(new Date())}, false)`, subscriptionId: memberships.stripeSubscriptionId, failedId: memberships.failedRenewalSubscriptionId }).from(memberships)
        .where(or(eq(memberships.stripeSubscriptionId, subscriptionId), eq(memberships.failedRenewalSubscriptionId, subscriptionId), job.subjectId ? eq(memberships.memberId, job.subjectId) : undefined))
        .orderBy(memberships.id).for("update");
      return !rows.some((row) => row.live && (row.subscriptionId === subscriptionId || row.failedId === subscriptionId));
    }) : { kind: "failed" as const, detail: "Stripe is not configured" };
    const failed = outcome.kind === "failed";
    const terminal = !failed || attempts.length + 1 >= RETRY_MS.length;
    await recordAuditIn(tx, {
      actor: null,
      action: failed
        ? terminal ? "membership.old_mandate_not_cancelled" : "membership.merge_mandate_retrying"
        : outcome.kind === "protected" ? "membership.merge_mandate_protected" : "membership.old_mandate_cancelled",
      subjectId: job.subjectId,
      detail: { subscriptionId, context: "merge", mergeMandateJobId: jobId, attempt: attempts.length + 1, terminal,
        ...(failed ? { error: outcome.detail } : {}), ...(failed && terminal ? { heldPaymentNoticeKey: `merge-mandate:${jobId}` } : {}) },
    });
    return failed && terminal;
  });
  if (notify) await sendMandateRoleAlert("membership", "treasurer");
}

/** Only explicitly queued requests are eligible, never historic failure logs. */
export async function sweepMergeMandates(now = new Date()): Promise<void> {
  const requests = await db.select({ id: auditLog.id }).from(auditLog).where(and(eq(auditLog.action, QUEUED), sql`${auditLog.id}::text not in (
    select detail->>'mergeMandateJobId' from audit_log
    where ${inArray(sql`action`, ATTEMPT_ACTIONS)} and detail->>'mergeMandateJobId' is not null and detail->>'terminal' = 'true'
  )`));
  for (const { id } of requests) {
    try {
      await attemptMergeMandate(id, now);
    } catch (err) {
      console.error("[merge] mandate cancellation sweep will retry a failed request", err);
    }
  }
}
