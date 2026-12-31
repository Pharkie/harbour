import { and, eq, inArray, sql } from "drizzle-orm";
import type Stripe from "stripe";

import { db } from "../db/client.js";
import { contributions, paymentDisputes } from "../db/schema/index.js";

import { getStripe, isStripeConfigured } from "./stripe-client.js";
import { everyRefund, recordRefundAudit, releaseFailedRefund } from "./stripe-refunds.js";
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
export async function settlePayment(paymentIntentId: string, now: Date, byHand = false): Promise<number> {
  const refunds = await everyRefund(paymentIntentId, 10_000);
  const rows = await waitingRows(paymentIntentId);
  // Stripe's total counts a refund still pending. One Harbour does not hold as
  // pending would be read as gone, so the payment is left until it is final.
  if (refunds.some((f) => (f.status === "pending" || f.status === "requires_action") && !rows.some((r) => f.id in pendingOf(r)))) return 0;
  const carries = (f: Stripe.Refund, r: Row, claim: string) => f.metadata?.harbour_contribution === r.id && f.metadata.harbour_claim === claim;

  // Every failed or cancelled one, waiting or not: a part recorded as made that
  // failed since keeps its sibling from ever being confirmed. Those go first, so
  // nobody is told of money that is about to be taken back.
  const waited = (f: Stripe.Refund) => rows.some((r) => f.id in pendingOf(r) || claimsOf(r).some((claim) => carries(f, r, claim)));
  for (const f of [...refunds.filter(gone), ...refunds.filter((f) => !gone(f) && waited(f))]) {
    await applySettlement(planSettlement({ type: "refund.updated", data: { object: f } } as unknown as Stripe.Event));
  }
  // A total that covers a claim confirms it, as `charge.refunded` would (a
  // refund the office made in the Dashboard instead).
  await reconcileRefunds(paymentIntentId, 0, byHand ? noticeDate(refunds, now) : undefined);

  let released = 0;
  for (const r of await waitingRows(paymentIntentId)) {
    for (const claim of claimsOf(r)) {
      const at = claimedAt(r, claim);
      if (!at || now.getTime() - Date.parse(at) < NEVER_RECEIVED_AFTER || refunds.some((f) => carries(f, r, claim))) continue;
      released += await releaseFailedRefund(
        { paymentIntentId, refundId: `never-received:${r.id}:${claim}`, amountPennies: (r.metadata!.refundUnconfirmed as Claims)[claim]!, contributionId: r.id, claimId: claim, reason: "Stripe never received it." },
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
/** The oldest refund a payer is still written to about, when it is read rather
 *  than heard. */
const NEWS = 72 * HOUR;

const gone = (f: Stripe.Refund) => f.status === "failed" || f.status === "canceled";

/** The date to put on the payer's notice, or null for no notice. Which refunds
 *  are the uncounted ones cannot be told, so all on the payment must be new. */
function noticeDate(refunds: Stripe.Refund[], now: Date): Date | null {
  const made = refunds.filter((f) => !gone(f)).map((f) => (f.created ? f.created * 1000 : now.getTime()));
  return made.length && made.every((at) => now.getTime() - at <= NEWS) ? new Date(Math.max(...made)) : null;
}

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

const rowsOf = (paymentIntentId: string) =>
  db
    .select({ id: contributions.id, memberId: contributions.memberId, type: contributions.type, amountPennies: contributions.amountPennies, carried: contributions.refundAmountPennies, stripeRefundId: contributions.stripeRefundId, metadata: contributions.metadata })
    .from(contributions)
    .where(eq(contributions.stripePaymentIntentId, paymentIntentId));

/** What the rows of one payment count as returned through Stripe: all they
 *  carry, less what staff settled another way, less a lost chargeback. */
async function countedPennies(paymentIntentId: string): Promise<number> {
  const rows = await rowsOf(paymentIntentId);
  const lost = await db.select({ amount: paymentDisputes.amountPennies }).from(paymentDisputes).where(and(eq(paymentDisputes.paymentIntentId, paymentIntentId), eq(paymentDisputes.outcome, "lost")));
  return rows.reduce((a, r) => a + (r.carried ?? 0) - Number(r.metadata?.refundElsewhere ?? 0), 0) - lost.reduce((a, r) => a + r.amount, 0);
}

/** Contribution ids, never anything about a person: the count-only run prints them. */
export type RecentRefunds = {
  /** A counted refund that failed: owed again. */
  failed: string[];
  /** A refund made and never counted. */
  made: string[];
  /** Of `made`, those whose payer is written to. */
  notified: string[];
  /** A WordPress-era refund with no refund in Stripe to match: left as it is. */
  left: string[];
};

/**
 * The wider nightly read, for a missed event on a payment with nothing waiting:
 * a refund that failed after Harbour counted it, or one made in Stripe that was
 * never counted. A payment with a claim waiting is left to the read above.
 *
 * A failed or cancelled refund is applied only where Harbour counts more than
 * Stripe holds, so one that was never counted (made and cancelled in Stripe)
 * raises nothing. On an imported payment it is applied only to a refund Harbour
 * itself made or recorded: WordPress's were also typed in by hand.
 *
 * `countOnly` reads and writes nothing (scripts/ops/check-recent-refunds.ts).
 */
export async function sweepRecentRefunds(now: Date = new Date(), { countOnly = false } = {}): Promise<RecentRefunds> {
  const result: RecentRefunds = { failed: [], made: [], notified: [], left: [] };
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
      const live = refunds.reduce((a, f) => a + (gone(f) ? 0 : f.amount), 0);
      const rows = await rowsOf(intent);
      const imported = rows.some((r) => r.metadata?.wpOrderId !== undefined);
      const heard = (f: Stripe.Refund) => rows.some((r) => (r.metadata?.refundFailed as Record<string, string> | undefined)?.[f.id] !== undefined);
      const counted = await countedPennies(intent);
      /** What the failed ones take back, for the count-only run. */
      let back = 0;
      if (counted > live) {
        const taken = refunds.filter((f) => gone(f) && !heard(f));
        const ourOwn = (f: Stripe.Refund) => !imported || f.metadata?.harbour_contribution !== undefined || rows.some((r) => r.stripeRefundId === f.id);
        if (taken.some((f) => !ourOwn(f))) result.left.push(...rows.map((r) => r.id));
        for (const f of taken.filter(ourOwn)) {
          if (countOnly) {
            back += f.amount;
            result.failed.push(f.metadata?.harbour_contribution ?? rows[0]!.id);
            continue;
          }
          if ((await countedPennies(intent)) <= live) break;
          // Released only: what was never counted is read below, where the
          // payer's notice is dated.
          const event = planSettlement({ type: "refund.updated", data: { object: f } } as unknown as Stripe.Event);
          if (event.kind === "record_refund_outcome" && (await releaseFailedRefund(event))) result.failed.push(f.metadata?.harbour_contribution ?? rows[0]!.id);
        }
      }
      const before = countOnly ? Math.max(0, counted - back) : await countedPennies(intent);
      if (live <= before) continue;
      const on = noticeDate(refunds, now);
      if (countOnly) {
        // No room is nothing to record (an imported order's fee, say).
        const found = rows.filter((r) => back > 0 || r.amountPennies > (r.carried ?? 0)).map((r) => r.id);
        result.made.push(...found);
        if (on) result.notified.push(...found);
        continue;
      }
      // As they stand after any release: a new refund of the same sum as one
      // just taken back is still new.
      const held = await rowsOf(intent);
      await reconcileRefunds(intent, 0, on);
      for (const r of await rowsOf(intent)) {
        const added = (r.carried ?? 0) - (held.find((x) => x.id === r.id)?.carried ?? 0);
        if (added <= 0) continue;
        result.made.push(r.id);
        if (on) result.notified.push(r.id);
        await recordRefundAudit(r, added, null, { note: on ? "Found by the nightly check" : "Found by the nightly check. No email sent" });
      }
    } catch (e) {
      console.warn(`[refunds] could not check ${intent}: ${e instanceof Error ? e.message : String(e)}`);
      if ((e as { type?: string } | null)?.type !== "StripeInvalidRequestError") failedReads.push(intent);
    }
  }
  if (failedReads.length) throw new Error(`could not check the refunds on ${failedReads.join(", ")}`);
  return result;
}
