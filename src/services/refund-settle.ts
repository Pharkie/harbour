import { eq, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { contributions, members } from "../db/schema/index.js";
import { UUID_RE } from "../lib/ids.js";
import { pounds } from "../lib/format.js";
import { nameOf } from "../lib/member-name.js";
import { MAX_SETTLE_REASON, outstandingRefund, refundStateOf, SETTLED_OUTCOME_LABEL, type RefundSettled, type SettledOutcome } from "../lib/refund-state.js";

import { recordAudit, resolveActor } from "./audit.js";
import { assertCan, assertNotViaKey, ServiceError, type Actor } from "./authz.js";
import { settlePayment } from "./refund-sweep.js";
import { isStripeConfigured } from "./stripe-client.js";
import { everyRefund } from "./stripe-refunds.js";

/** Longer than a `refunds.create` can take to answer. */
const IN_FLIGHT_MS = 5 * 60_000;

const STILL_PROCESSING = "Stripe is still processing this refund. Try again once it has finished.";

/**
 * Staff mark a refund note as dealt with: the money went back another way, or
 * none is due. No money moves and no refund is ever asked of Stripe.
 *
 * Stripe is READ first, and what it holds is applied by the usual code, so a
 * refund that failed or went through unheard is counted before anyone's word
 * is, and one already known to have failed never raises the note again.
 *
 * `refunded` counts the outstanding money as returned (net in every report, and
 * off the gift for Gift Aid). `metadata.refundElsewhere` keeps the pennies
 * Stripe never held, so its totals are compared without them. `not_due` leaves
 * the money with the Society: a gift is claimable in full again.
 */
export async function markRefundSettled(actor: Actor, id: string, input: { outcome?: unknown; reason?: unknown }, now: Date = new Date()): Promise<void> {
  assertCan(actor, "money", "edit");
  assertNotViaKey(actor);
  const outcome = input.outcome as SettledOutcome;
  if (outcome !== "refunded" && outcome !== "not_due") throw new ServiceError("invalid", "Choose what happened to the money.");
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!reason) throw new ServiceError("invalid", "Give a reason.");
  if (reason.length > MAX_SETTLE_REASON) throw new ServiceError("invalid", `Keep the reason under ${MAX_SETTLE_REASON} characters.`);
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "No such payment.");
  const [found] = await db.select({ intent: contributions.stripePaymentIntentId, note: contributions.refundNote, status: contributions.status }).from(contributions).where(eq(contributions.id, id));
  if (!found) throw new ServiceError("not_found", "No such payment.");
  if (!refundStateOf(found.note, found.status)) throw new ServiceError("invalid", "No refund is waiting on this payment.");

  if (found.intent && isStripeConfigured()) {
    let pending: boolean;
    try {
      pending = (await everyRefund(found.intent, 5000)).some((f) => f.status === "pending" || f.status === "requires_action");
      if (!pending) await settlePayment(found.intent, now);
    } catch (e) {
      console.warn(`[refunds] could not read ${found.intent} before settling: ${e instanceof Error ? e.message : String(e)}`);
      // Not on this account: Stripe will never answer for it, so it is not waited on.
      if ((e as { type?: string } | null)?.type !== "StripeInvalidRequestError") throw new ServiceError("invalid", "Stripe couldn’t be read. Try again.");
      pending = false;
    }
    if (pending) throw new ServiceError("invalid", STILL_PROCESSING);
  }

  const { actorLabel } = await resolveActor(actor);
  const done = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(contributions).where(eq(contributions.id, id)).for("update");
    const state = row && refundStateOf(row.refundNote, row.status);
    // Stripe's own record has just cleared it: nothing left for anyone to say.
    if (!row || !state) return null;
    const meta: Record<string, unknown> = { ...row.metadata };
    const made = Object.values((meta.refundClaimedAt ?? {}) as Record<string, string>);
    const claims = Object.keys((meta.refundUnconfirmed ?? {}) as Record<string, number>);
    const inFlight = claims.length && !meta.refundUnanswered && made.some((at) => now.getTime() - Date.parse(at) < IN_FLIGHT_MS);
    if (meta.refundPending !== undefined || inFlight) throw new ServiceError("invalid", STILL_PROCESSING);

    const { owed, claimed } = outstandingRefund(row, state);
    const carried = row.refundAmountPennies ?? 0;
    const after = outcome === "refunded" ? carried + owed : carried - claimed;
    const full = after >= row.amountPennies;
    delete meta.refundUnconfirmed;
    delete meta.refundUnanswered;
    delete meta.refundOwed;
    // A released claim's key is never used again (stripe-refunds.ts).
    if (outcome === "not_due" && claims.length) meta.refundReleased = Number(meta.refundReleased ?? 0) + 1;
    if (outcome === "refunded") meta.refundElsewhere = Number(meta.refundElsewhere ?? 0) + owed + claimed;
    const pennies = owed + claimed;
    meta.refundSettledByHand = { at: now.toISOString(), by: actorLabel, outcome, reason, pennies } satisfies RefundSettled;
    await tx
      .update(contributions)
      .set({
        status: full ? "refunded" : "succeeded",
        refundedAt: full ? sql`coalesce(${contributions.refundedAt}, ${now.toISOString()}::timestamptz)` : null,
        refundAmountPennies: after || null,
        refundNote: null,
        metadata: meta,
      })
      .where(eq(contributions.id, id));
    return { memberId: row.memberId, type: row.type, pennies };
  });
  if (!done) return;

  let subjectLabel: string | null = null;
  if (done.memberId) {
    const [m] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email }).from(members).where(eq(members.id, done.memberId));
    if (m) subjectLabel = nameOf(m) || m.email;
  }
  await recordAudit({
    actor,
    action: "payment.refund_settled",
    subjectId: done.memberId,
    subjectLabel,
    detail: { amount: pounds(done.pennies), what: done.type, outcome: SETTLED_OUTCOME_LABEL[outcome], reason, contributionId: id },
  });
}
