import { and, eq, inArray, sql } from "drizzle-orm";
import type Stripe from "stripe";

import { db } from "../db/client.js";
import { contributions, paymentDisputes } from "../db/schema/index.js";

import { getStripe, isStripeConfigured } from "./stripe-client.js";
import { everyRefund, releaseFailedRefund } from "./stripe-refunds.js";
import { planSettlement } from "./stripe-settlement-plan.js";
import { applySettlement, reconcileRefunds } from "./stripe-settlement.js";

// A refund held as pending or unconfirmed waits for Stripe's event. This reads
// Stripe for one that has waited, so a missed event heals. What Stripe holds is
// settled by the code that handles the events; nothing here makes a refund.

const HOUR = 3_600_000;
/** How long a claim waits for its event before Stripe is asked. */
const ASK_AFTER = 24 * HOUR;
/** Stripe's idempotency key lasts 24 hours. Well after that, a claim no refund
 *  carries was never received. */
const NEVER_RECEIVED_AFTER = 72 * HOUR;

type Claims = Record<string, number>;
type Row = { id: string; intent: string | null; metadata: Record<string, unknown> | null };

const waitingRows = (paymentIntentId?: string): Promise<Row[]> =>
  db
    .select({ id: contributions.id, intent: contributions.stripePaymentIntentId, metadata: contributions.metadata })
    .from(contributions)
    .where(sql`${contributions.metadata}->'refundUnconfirmed' is not null ${paymentIntentId ? sql`and ${contributions.stripePaymentIntentId} = ${paymentIntentId}` : sql``}`);

const claimsOf = (r: Row) => Object.keys((r.metadata?.refundUnconfirmed ?? {}) as Claims);
/** When a claim was made, or first met by the sweep if made before that was kept. */
const claimedAt = (r: Row, claim: string) => (r.metadata?.refundClaimedAt as Record<string, string> | undefined)?.[claim];
const pendingOf = (r: Row) => (r.metadata?.refundPending ?? {}) as Record<string, string>;

/** Settle what has waited on one payment. Returns how many claims Stripe never
 *  received were released. */
export async function settlePayment(paymentIntentId: string, now: Date): Promise<number> {
  const refunds = await everyRefund(paymentIntentId, 10_000);
  const rows = await waitingRows(paymentIntentId);
  // Stripe's total counts a refund still pending. One Harbour does not hold as
  // pending would be read as gone, so the payment is left until it is final.
  if (refunds.some((f) => (f.status === "pending" || f.status === "requires_action") && !rows.some((r) => f.id in pendingOf(r)))) return 0;
  const carries = (f: Stripe.Refund, r: Row, claim: string) => f.metadata?.harbour_contribution === r.id && f.metadata.harbour_claim === claim;

  // Every failed or cancelled one, waiting or not: a part recorded as made that
  // failed since keeps its sibling from ever being confirmed. Those go first, so
  // nobody is told of money that is about to be taken back.
  const gone = (f: Stripe.Refund) => f.status === "failed" || f.status === "canceled";
  const waited = (f: Stripe.Refund) => rows.some((r) => f.id in pendingOf(r) || claimsOf(r).some((claim) => carries(f, r, claim)));
  for (const f of [...refunds.filter(gone), ...refunds.filter((f) => !gone(f) && waited(f))]) {
    await applySettlement(planSettlement({ type: "refund.updated", data: { object: f } } as unknown as Stripe.Event));
  }
  // A total that covers a claim confirms it, as `charge.refunded` would (a
  // refund the office made in the Dashboard instead).
  await reconcileRefunds(paymentIntentId, 0);

  let released = 0;
  for (const r of await waitingRows(paymentIntentId)) {
    for (const claim of claimsOf(r)) {
      const at = claimedAt(r, claim);
      if (!at || now.getTime() - Date.parse(at) < NEVER_RECEIVED_AFTER || refunds.some((f) => carries(f, r, claim))) continue;
      released += await releaseFailedRefund(
        { paymentIntentId, refundId: `never-received:${r.id}:${claim}`, amountPennies: (r.metadata!.refundUnconfirmed as Claims)[claim]!, contributionId: r.id, claimId: claim, reason: null },
        true,
      );
    }
  }
  // Another claim on this payment may have been waiting on the one released.
  if (released) await reconcileRefunds(paymentIntentId, released);
  return released;
}

/** A claim made before the time was kept starts its wait when first met. */
async function timeClaim(id: string, claim: string, now: Date): Promise<void> {
  await db
    .update(contributions)
    .set({ metadata: sql`${contributions.metadata} || jsonb_build_object('refundClaimedAt', coalesce(${contributions.metadata}->'refundClaimedAt', '{}'::jsonb) || jsonb_build_object(${claim}::text, ${now.toISOString()}::text))` })
    .where(eq(contributions.id, id));
}

/**
 * The nightly read (jobs.ts, daily housekeeping). A payment Stripe cannot
 * answer for is left exactly as it is and the job fails, so it is seen; one
 * Stripe refuses to read (not on this account) is only logged.
 */
export async function sweepWaitingRefunds(now: Date = new Date()): Promise<{ asked: number; released: number }> {
  const result = { asked: 0, released: 0 };
  if (!isStripeConfigured()) return result;
  const intents = new Set<string>();
  for (const r of await waitingRows()) {
    if (!r.intent) continue;
    for (const claim of claimsOf(r)) {
      const at = claimedAt(r, claim);
      if (!at) await timeClaim(r.id, claim, now);
      if (!at || now.getTime() - Date.parse(at) >= ASK_AFTER) intents.add(r.intent);
    }
  }
  const failed: string[] = [];
  for (const intent of intents) {
    result.asked += 1;
    try {
      result.released += await settlePayment(intent, now);
    } catch (e) {
      console.warn(`[refunds] could not settle ${intent}: ${e instanceof Error ? e.message : String(e)}`);
      if ((e as { type?: string } | null)?.type !== "StripeInvalidRequestError") failed.push(intent);
    }
  }
  if (failed.length) throw new Error(`could not settle the refunds on ${failed.join(", ")}`);
  return result;
}

/** How far back the wider read looks. Stripe says a refund can fail up to 30
 *  days after it was made (https://docs.stripe.com/refunds#failed-refunds). */
const RECENT = 60 * 24 * HOUR;

/** Every refund made since `since`, whatever it is now. */
async function refundsSince(since: Date): Promise<Stripe.Refund[]> {
  const all: Stripe.Refund[] = [];
  for (;;) {
    const after = all.at(-1)?.id;
    const page = await getStripe().refunds.list({ created: { gte: Math.floor(since.getTime() / 1000) }, limit: 100, ...(after ? { starting_after: after } : {}) }, { timeout: 10_000, maxNetworkRetries: 1 });
    all.push(...page.data);
    if (!page.has_more) return all;
    if (!page.data.length) throw new Error("Stripe gave an empty page of refunds and said there are more");
  }
}

/** What the rows of one payment count as returned through Stripe: all they
 *  carry, less what staff settled another way, less a lost chargeback. */
async function countedPennies(paymentIntentId: string): Promise<number> {
  const rows = await db.select({ carried: contributions.refundAmountPennies, metadata: contributions.metadata }).from(contributions).where(eq(contributions.stripePaymentIntentId, paymentIntentId));
  const lost = await db.select({ amount: paymentDisputes.amountPennies }).from(paymentDisputes).where(and(eq(paymentDisputes.paymentIntentId, paymentIntentId), eq(paymentDisputes.outcome, "lost")));
  return rows.reduce((a, r) => a + (r.carried ?? 0) - Number(r.metadata?.refundElsewhere ?? 0), 0) - lost.reduce((a, r) => a + r.amount, 0);
}

/**
 * The wider nightly read, for a missed event on a payment with nothing waiting:
 * a refund that failed after Harbour counted it, or one made in Stripe that was
 * never counted. A payment with a claim waiting is left to the read above.
 *
 * A failed or cancelled refund is applied only where Harbour counts more than
 * Stripe holds, so one that was never counted (made and cancelled in Stripe)
 * raises nothing.
 */
export async function sweepRecentRefunds(now: Date = new Date()): Promise<{ failed: number; made: number }> {
  const result = { failed: 0, made: 0 };
  if (!isStripeConfigured()) return result;
  const recent = await refundsSince(new Date(now.getTime() - RECENT));
  const intents = [...new Set(recent.map((f) => (typeof f.payment_intent === "string" ? f.payment_intent : null)).filter((i): i is string => i !== null))];
  if (!intents.length) return result;
  const ours = await db.selectDistinct({ intent: contributions.stripePaymentIntentId }).from(contributions).where(inArray(contributions.stripePaymentIntentId, intents));
  const waiting = new Set((await waitingRows()).map((r) => r.intent));
  const failedReads: string[] = [];
  for (const { intent } of ours) {
    if (!intent || waiting.has(intent)) continue;
    try {
      const refunds = await everyRefund(intent, 10_000);
      // A refund still pending is in Stripe's total and has not moved.
      if (refunds.some((f) => f.status === "pending" || f.status === "requires_action")) continue;
      const live = refunds.reduce((a, f) => a + (f.status === "failed" || f.status === "canceled" ? 0 : f.amount), 0);
      for (const f of refunds.filter((x) => x.status === "failed" || x.status === "canceled")) {
        if ((await countedPennies(intent)) <= live) break;
        const done = await applySettlement(planSettlement({ type: "refund.updated", data: { object: f } } as unknown as Stripe.Event));
        result.failed += done.changed ? 1 : 0;
      }
      if (live > (await countedPennies(intent))) {
        const before = await countedPennies(intent);
        await reconcileRefunds(intent, 0);
        if ((await countedPennies(intent)) > before) result.made += 1;
      }
    } catch (e) {
      console.warn(`[refunds] could not check ${intent}: ${e instanceof Error ? e.message : String(e)}`);
      if ((e as { type?: string } | null)?.type !== "StripeInvalidRequestError") failedReads.push(intent);
    }
  }
  if (failedReads.length) throw new Error(`could not check the refunds on ${failedReads.join(", ")}`);
  return result;
}
