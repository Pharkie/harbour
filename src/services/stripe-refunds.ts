import { createHash } from "node:crypto";
import { and, eq, ne, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { UUID_RE } from "../lib/ids.js";
import { accreditationSubmissions, contributions, members } from "../db/schema/index.js";
import { pounds } from "../lib/format.js";
import { nameOf } from "../lib/member-name.js";

import { recordAudit } from "./audit.js";
import type { Actor } from "./authz.js";
import { getStripe, isStripeConfigured } from "./stripe-client.js";

// ── Refunds ──────────────────────────────────────────────────────────────────
// Cancelling a booking or an event refunds what was paid. A refund moves real
// money and cannot be undone, so three independent guards each prevent a
// double refund:
//
//  1. The amount is CLAIMED on the row, under its lock, BEFORE calling Stripe:
//     `refund_amount_pennies` grows by it, and `refunded_at` is stamped once the
//     row is covered in full, so two concurrent cancellations can't both refund.
//  2. A Stripe idempotency key derived from the contribution id and what was
//     already refunded: a retry that beats the claim gets the original refund.
//  3. Only a `succeeded` contribution with a payment intent is refundable; a
//     free ticket, a pending checkout or an already-refunded row is a no-op.
//
// If Stripe refuses, the claim is released and the reason recorded, so the
// office sees it needs a human. If Stripe does not answer (timeout, 5xx), the
// refund may have happened: the claim STAYS, so it is never sent twice, and the
// row says it is unconfirmed until `charge.refunded` finishes it
// (stripe-settlement.ts). Only the Stripe call can fail a refund: once it has
// answered, a write of ours that fails leaves the claim for that event.
//
// `metadata.refundUnconfirmed` holds each claim Stripe has not yet answered for,
// its pennies keyed on what had gone back before it. It is written WITH the claim, so the
// event finds it in whichever order the two arrive. `metadata.refundUnanswered`
// is the pennies Stripe never answered for, which the event tells the payer of.

/** `refund_note` while Stripe's answer is unknown; `charge.refunded` clears it. */
export const UNCONFIRMED_REFUND_NOTE = "Refund unconfirmed: Stripe did not answer. Check this payment in Stripe.";

/** The errors that say Stripe made no refund. Anything else may have. */
const STRIPE_REFUSED = new Set(["StripeInvalidRequestError", "StripeCardError", "StripeIdempotencyError", "StripeRateLimitError", "StripeAuthenticationError", "StripePermissionError"]);

export type RefundOutcome =
  | { ok: true; refunded: true; amountPennies: number; refundId: string | null }
  /** Nothing to refund — free, unpaid, already refunded, or Stripe dormant. */
  | { ok: true; refunded: false; reason: "nothing_to_refund" | "already_refunded" | "not_configured" | "manual_payment" }
  /** Stripe did not answer: made or not, nobody knows yet. Never said to have
   *  failed, or somebody would refund it again. */
  | { ok: false; reason: "unconfirmed"; detail: string }
  | { ok: false; reason: "error"; detail: string };

/**
 * Write the trail entry for a refund that moved money. It lives in
 * `refundContribution`, the chokepoint every refund passes through, so every
 * refund is trailed however it was triggered; it files under Payments.
 *
 * `subjectId` is the contribution's member (`audit_log.subject_id` is a foreign
 * key to `members`), null for a non-member's ticket. Never an event id: the key
 * would refuse it and `recordAudit` swallows the error.
 *
 * Only a refund that returned money records. "Refund owed" (Stripe dormant, or
 * a payment the office took) writes `refundNote` instead.
 */
export async function recordRefundAudit(
  c: { id: string; memberId: string | null; type: string; amountPennies: number },
  amountPennies: number,
  refundId: string | null,
  opts: { note?: string; actor?: Actor },
): Promise<void> {
  let subjectLabel: string | null = null;
  if (c.memberId) {
    const [m] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email }).from(members).where(eq(members.id, c.memberId)).limit(1);
    if (m) subjectLabel = nameOf(m) || m.email;
  }
  await recordAudit({
    // Undefined when a job or webhook refunds; recordAudit then writes "Unknown".
    actor: opts.actor ?? null,
    action: "payment.refunded",
    subjectId: c.memberId,
    subjectLabel,
    // `note` carries why ("Event cancelled: …"). `detail` is JSONB, which sorts
    // keys by length then bytes, so key order here is not the display order.
    detail: { amount: pounds(amountPennies), what: c.type, reason: opts.note ?? null, refundId: refundId ?? "Confirmed by Stripe without a refund id", contributionId: c.id },
  });
}

/**
 * Refund a contribution, in full or (`amountPennies`) in part. Safe to call for
 * anything (free tickets, pending payments, already-refunded rows): it decides
 * whether there's money to return. Never throws: a cancellation must still
 * complete if the refund fails, with the failure recorded for the office.
 *
 * 🛑 ONLY THIS ROW'S MONEY GOES BACK, NEVER THE WHOLE PAYMENT. A booking with a
 * gift is two rows paid by one payment intent (`settle_contribution` stamps it
 * on both); a refund with no amount would return the gift too while the
 * donation row stayed `succeeded`, Gift Aid and all. So Stripe is always told
 * the amount: what is left of this row, or the part asked for (one seat of a
 * booking for several, `cancelTicket`).
 *
 * 🛑 THE AMOUNT IS WRITTEN BEFORE STRIPE IS CALLED, so `charge.refunded`, which
 * can arrive before the call returns, finds this row already accounting for
 * its refund (`record_refund` leaves a covered row alone) instead of spreading
 * it over the gift beside it.
 */
export async function refundContribution(contributionId: string, opts: { note?: string; actor?: Actor; amountPennies?: number } = {}): Promise<RefundOutcome> {
  if (!UUID_RE.test(contributionId)) return { ok: true, refunded: false, reason: "nothing_to_refund" };
  const [c] = await db
    .select({
      id: contributions.id,
      status: contributions.status,
      amountPennies: contributions.amountPennies,
      paymentIntentId: contributions.stripePaymentIntentId,
      refundedAt: contributions.refundedAt,
      source: contributions.source,
      // For the audit entry's subject — see the recordAudit call below.
      memberId: contributions.memberId,
      type: contributions.type,
    })
    .from(contributions)
    .where(eq(contributions.id, contributionId))
    .limit(1);
  if (!c) return { ok: true, refunded: false, reason: "nothing_to_refund" };
  if (c.refundedAt) return { ok: true, refunded: false, reason: "already_refunded" };
  // Before the no-money guard: a manual payment has no payment intent but did
  // take money, which has to go back the way it came.
  if (c.source === "manual" && c.status === "succeeded" && c.amountPennies > 0 && opts.amountPennies !== 0) {
    await db
      .update(contributions)
      .set({ refundNote: "Refund owed — this payment was recorded by the office, so Stripe can't reverse it. Refund it the way it was taken, then mark it here." })
      .where(eq(contributions.id, contributionId));
    return { ok: true, refunded: false, reason: "manual_payment" };
  }

  // Free tickets and never-settled checkouts took no money; nor does a part
  // worth nothing (a committee member's free place in a booking for several).
  if (c.status !== "succeeded" || !c.paymentIntentId || c.amountPennies <= 0 || (opts.amountPennies ?? 1) <= 0) {
    return { ok: true, refunded: false, reason: "nothing_to_refund" };
  }
  if (!isStripeConfigured()) {
    // Dormant: record that a refund is owed so it isn't quietly forgotten, but
    // don't claim it happened.
    await db.update(contributions).set({ refundNote: "Refund owed — Stripe was not configured when this was cancelled." }).where(eq(contributions.id, contributionId));
    return { ok: true, refunded: false, reason: "not_configured" };
  }

  // GUARD 1 — claim it, under the row's lock. What is left is the amount less
  // what has already gone back (here, or from the Stripe dashboard); a part
  // asked for is never more than that, and the whole of it stamps `refunded_at`,
  // which a second caller then finds and stops at.
  const claim = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ amountPennies: contributions.amountPennies, refundAmountPennies: contributions.refundAmountPennies, refundedAt: contributions.refundedAt })
      .from(contributions)
      .where(eq(contributions.id, contributionId))
      .for("update");
    if (!row || row.refundedAt) return null;
    const before = row.refundAmountPennies ?? 0;
    const take = Math.min(opts.amountPennies ?? Infinity, row.amountPennies - before);
    if (take <= 0) return null;
    const full = before + take >= row.amountPennies;
    // 🛑 NOT THE REASON INTO `refund_note`. That column is what Sales lists as
    // "refund owed or failed" on any row still `succeeded`, and a part refunded
    // (one place of a booking for several) stays `succeeded`, so a reason there
    // listed a refund that went through as needing attention, for ever. Why it
    // was refunded is on the audit entry (`recordRefundAudit`) and the place.
    await tx
      .update(contributions)
      .set({
        refundAmountPennies: before + take,
        ...(full ? { refundedAt: new Date() } : {}),
        metadata: sql`coalesce(${contributions.metadata}, '{}'::jsonb) || jsonb_build_object('refundUnconfirmed', coalesce(${contributions.metadata}->'refundUnconfirmed', '{}'::jsonb) || jsonb_build_object(${String(before)}::text, ${take}::int))`,
      })
      .where(eq(contributions.id, contributionId));
    return { before, take, full };
  });
  if (!claim) return { ok: true, refunded: false, reason: "already_refunded" };
  const key = String(claim.before);
  // The other claims still unanswered once this one is, and the row without it.
  const others = sql`nullif(coalesce(${contributions.metadata}->'refundUnconfirmed', '{}'::jsonb) - ${key}::text, '{}'::jsonb)`;
  const answered = sql<Record<string, unknown>>`case when ${others} is null then coalesce(${contributions.metadata}, '{}'::jsonb) - 'refundUnconfirmed' else ${contributions.metadata} || jsonb_build_object('refundUnconfirmed', ${others}) end`;

  let refundId: string;
  try {
    ({ id: refundId } = await getStripe().refunds.create(
      { payment_intent: c.paymentIntentId, amount: claim.take, reason: "requested_by_customer" },
      // GUARD 2 — Stripe de-duplicates on this key, so even a racing retry that
      // slipped past the claim returns the SAME refund instead of a second one.
      // The first refund of a row keeps the key it always had; a later part is
      // keyed on what had gone back before it, which only that part can claim.
      { idempotencyKey: claim.before === 0 ? `harbour-refund-${contributionId}` : `harbour-refund-${contributionId}-after-${claim.before}` },
    ));
  } catch (e) {
    const detail = e instanceof Error ? e.message : "refund failed";
    if (!STRIPE_REFUSED.has((e as { type?: string } | null)?.type ?? "")) {
      // No answer is not a refusal. An earlier note stays: it may be owed still.
      const [waiting] = await db
        .update(contributions)
        .set({
          refundNote: sql`coalesce(${contributions.refundNote}, ${UNCONFIRMED_REFUND_NOTE})`,
          metadata: sql`${contributions.metadata} || jsonb_build_object('refundUnanswered', coalesce((${contributions.metadata}->>'refundUnanswered')::int, 0) + ${claim.take}::int)`,
        })
        .where(and(eq(contributions.id, contributionId), sql`${contributions.metadata}->'refundUnconfirmed'->>${key}::text is not null`))
        .returning({ id: contributions.id });
      if (waiting) return { ok: false, reason: "unconfirmed", detail };
      // `charge.refunded` got here first: it was made.
      return recorded(null);
    }
    // Stripe refused (already refunded there, a dispute, insufficient balance…).
    // RELEASE the claim and say why, so this surfaces as needing a human rather
    // than sitting there looking refunded.
    await db
      .update(contributions)
      .set({
        status: "succeeded",
        refundedAt: null,
        metadata: answered,
        refundAmountPennies: sql`nullif(coalesce(${contributions.refundAmountPennies}, 0) - ${claim.take}, 0)`,
        refundNote: `Refund FAILED — needs manual attention in Stripe. ${detail}`.slice(0, 500),
      })
      .where(eq(contributions.id, contributionId));
    // A `charge.refunded` that arrived while the claim was held found nothing
    // new, so ask Stripe what is refunded. Best-effort.
    try {
      const { reconcileRefunds } = await import("./stripe-settlement.js");
      await reconcileRefunds(c.paymentIntentId, 0);
    } catch (err) {
      console.warn(`[stripe] could not re-read refunds on ${c.paymentIntentId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { ok: false, reason: "error", detail };
  }

  return recorded(refundId);

  /** The money has gone back, so nothing from here on is a failed refund. */
  async function recorded(id: string | null): Promise<RefundOutcome> {
    const take = claim!.take;
    try {
      // A row covered in full owes nothing, so an earlier "refund owed" goes. A
      // part leaves it: the row cannot say whether the rest is still owed. Nor
      // is a row finished while another claim on it is unanswered.
      const done = sql`${claim!.full}::boolean and ${others} is null`;
      await db
        .update(contributions)
        .set({
          status: sql`case when ${done} then 'refunded' else ${contributions.status} end`,
          refundNote: sql`case when ${done} then null else ${contributions.refundNote} end`,
          ...(id ? { stripeRefundId: id } : {}),
          metadata: answered,
        })
        .where(eq(contributions.id, contributionId));
      await recordRefundAudit(c!, take, id, opts);
    } catch (e) {
      console.error(`[stripe] refund ${id ?? ""} was made but not recorded on ${contributionId}; charge.refunded finishes it`, e);
    }
    return { ok: true, refunded: true, amountPennies: take, refundId: id };
  }
}

/**
 * The one-off payments that buy ONE thing, which a person pays for once: a
 * UKCP fee, a journal article, a journal issue. Each remembers its open
 * Checkout Session, so pressing Pay or Buy again closes the earlier page
 * (`closeEarlierCheckout`), and a second payment that lands anyway is given
 * back (`refundSecondPayment`, `repeatPurchaseOf`). `itemKey` is the metadata
 * key naming the thing paid for.
 *
 * Not a donation (giving twice is two gifts) nor an event ticket (a second
 * booking is a second place; an event RECORDING is the exception, `onePaymentOf`). A membership follows the same rule on a
 * subscription: `closeEarlierMembershipCheckout`, then `secondSubscriptionOf`.
 */
export const ONE_PAYMENT: Partial<Record<string, { itemKey: string; what: string }>> = {
  registration_fee: { itemKey: "submissionId", what: "one UKCP fee" },
  article_purchase: { itemKey: "articleId", what: "one journal article" },
  issue_purchase: { itemKey: "issueId", what: "one journal issue" },
};

/**
 * What a contribution buys once, if it is one of those: its type's entry in
 * `ONE_PAYMENT`, or, for an event RECORDING (an `event_ticket` row marked
 * `metadata.recording`, which a place is not), the event as the item. A place is
 * a second place; a second payment for the same recording is a second payment
 * for the same thing (services/event-recording-sales.ts).
 */
export function onePaymentOf(c: { type: string; metadata: Record<string, unknown> | null }): { itemKey: string; what: string } | undefined {
  if (c.type === "event_ticket" && c.metadata?.recording === true) return { itemKey: "eventId", what: "one event recording" };
  return ONE_PAYMENT[c.type];
}

/** Return a second payment's money and tell the payer, as for any refund. If
 *  Stripe refuses, the line carries "Refund FAILED", which Sales lists. */
export async function refundSecondPaymentLine(contributionId: string, memberId: string | null, what: string): Promise<void> {
  const refund = await refundContribution(contributionId, { note: `Paid twice: the second payment for ${what}` });
  if (refund.ok && refund.refunded && memberId) {
    const { sendRefundNotice } = await import("./payment-emails.js");
    await sendRefundNotice({ memberId, refundedPennies: refund.amountPennies, contributionIds: [contributionId], ref: refund.refundId ?? contributionId }).catch(() => undefined);
  }
}

/**
 * A second payment onto a line already paid (two Stripe pages open for one UKCP
 * fee or one signed-in purchase), given back.
 *
 * It gets a ledger line of its own (the money did come in), whose id is made
 * from the payment intent, so the webhook and the success page arriving
 * together, or a redelivery, find the one line rather than making two; then
 * `refundContribution` returns it, with every guard that has (claim, Stripe
 * idempotency key, audit entry), and the payer is told.
 */
export async function refundSecondPayment(
  paid: { id: string; memberId: string | null; type: (typeof contributions.$inferSelect)["type"]; metadata: Record<string, unknown> | null },
  paymentIntentId: string,
  amountPennies: number,
): Promise<void> {
  const hex = createHash("sha256").update(`harbour-second-payment:${paymentIntentId}`).digest("hex");
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  const one = onePaymentOf(paid);
  const itemKey = one?.itemKey;
  await db
    .insert(contributions)
    .values({
      id,
      memberId: paid.memberId,
      type: paid.type,
      amountPennies,
      status: "succeeded",
      stripePaymentIntentId: paymentIntentId,
      metadata: { ...(itemKey ? { [itemKey]: paid.metadata?.[itemKey] ?? null } : {}), ...(paid.metadata?.recording === true ? { recording: true } : {}), secondPaymentOf: paid.id },
    })
    .onConflictDoNothing();
  await refundSecondPaymentLine(id, paid.memberId, one?.what ?? "one item");
}

/**
 * Whether this settled journal purchase buys again what its buyer already
 * holds: the id of the purchase it repeats, or null.
 *
 * A guest has no account until the payment names one, so two signed-out tabs
 * make two lines and two Stripe pages, and nothing can close the first. Both
 * paid, both settle to the one buyer. The purchase that settled first is kept;
 * this one is marked `secondPaymentOf` and given back.
 *
 * 🛑 DECIDED ONCE, UNDER THE BUYER'S ROW LOCK, AND KEPT ON THE ROW, either
 * way: `secondPaymentOf` names the purchase it repeats, or is null for one
 * that is the purchase. Two settlements arriving together would otherwise each
 * find the other and both refund, and the webhook and the success page for ONE
 * line, a moment apart, could decide differently (one sending the receipt, the
 * other the refund). One at a time, the first finds nothing and keeps; the
 * second finds it and marks itself; a repeat is never what a later one repeats.
 */
export async function repeatPurchaseOf(contributionId: string): Promise<string | null> {
  const [me] = await db
    .select({ memberId: contributions.memberId, type: contributions.type, status: contributions.status, metadata: contributions.metadata })
    .from(contributions)
    .where(eq(contributions.id, contributionId))
    .limit(1);
  const isRecording = me?.type === "event_ticket" && me.metadata?.recording === true;
  const itemKey = me && (me.type === "article_purchase" || me.type === "issue_purchase" || isRecording) ? onePaymentOf(me)?.itemKey : undefined;
  const itemId = itemKey ? me?.metadata?.[itemKey] : undefined;
  if (!me?.memberId || me.status !== "succeeded" || !itemKey || typeof itemId !== "string") return null;
  const buyer = me.memberId;
  return db.transaction(async (tx) => {
    await tx.select({ id: members.id }).from(members).where(eq(members.id, buyer)).for("update");
    const [now] = await tx.select({ metadata: contributions.metadata }).from(contributions).where(eq(contributions.id, contributionId));
    if (now?.metadata && "secondPaymentOf" in now.metadata) {
      const marked = now.metadata.secondPaymentOf;
      return typeof marked === "string" ? marked : null;
    }
    const [held] = await tx
      .select({ id: contributions.id })
      .from(contributions)
      .where(
        and(
          eq(contributions.memberId, buyer),
          eq(contributions.type, me.type),
          eq(contributions.status, "succeeded"),
          ne(contributions.id, contributionId),
          sql`${contributions.metadata}->>${itemKey}::text = ${itemId}`,
          // A recording and a place on one event share the event id: only
          // another recording is a repeat of one.
          isRecording ? sql`${contributions.metadata}->>'recording' = 'true'` : sql`true`,
          sql`${contributions.metadata}->>'secondPaymentOf' is null`,
        ),
      )
      .orderBy(contributions.createdAt, contributions.id)
      .limit(1);
    await tx
      .update(contributions)
      .set({ metadata: sql`coalesce(${contributions.metadata}, '{}'::jsonb) || jsonb_build_object('secondPaymentOf', ${held?.id ?? null}::text)` })
      .where(eq(contributions.id, contributionId));
    return held?.id ?? null;
  });
}

/**
 * Whether this settled UKCP fee payment pays a renewal whose fee is already
 * paid by another line: the id of the line that paid it, or null.
 *
 * The fee's lock (`withFeeLock`) keeps a card page and the office's record of
 * the fee apart, so this is the backstop: a payment page Harbour could not
 * close (its Session never kept on the row, say) paid after the office
 * recorded the fee, or after another page paid it. The line that paid first
 * is kept, the office's record included; this one is marked
 * `secondPaymentOf` and given back.
 *
 * 🛑 DECIDED ONCE, UNDER THE RENEWAL'S ROW LOCK, AND KEPT ON THE ROW, as
 * `repeatPurchaseOf` is, and the office's record of the fee takes the same
 * lock (`payRegistrationFee`): of two arriving together, the first keeps and
 * the second finds it.
 */
export async function secondFeePaymentOf(contributionId: string): Promise<string | null> {
  const [me] = await db.select({ type: contributions.type, status: contributions.status, metadata: contributions.metadata }).from(contributions).where(eq(contributions.id, contributionId)).limit(1);
  const subId = me?.type === "registration_fee" ? me.metadata?.submissionId : undefined;
  if (me?.status !== "succeeded" || typeof subId !== "string" || !UUID_RE.test(subId)) return null;
  return db.transaction(async (tx) => {
    await tx.select({ id: accreditationSubmissions.id }).from(accreditationSubmissions).where(eq(accreditationSubmissions.id, subId)).for("update");
    const [now] = await tx.select({ metadata: contributions.metadata }).from(contributions).where(eq(contributions.id, contributionId));
    if (now?.metadata && "secondPaymentOf" in now.metadata) {
      const marked = now.metadata.secondPaymentOf;
      return typeof marked === "string" ? marked : null;
    }
    const [held] = await tx
      .select({ id: contributions.id })
      .from(contributions)
      .where(
        and(
          eq(contributions.type, "registration_fee"),
          eq(contributions.status, "succeeded"),
          ne(contributions.id, contributionId),
          sql`${contributions.metadata}->>'submissionId' = ${subId}`,
          sql`${contributions.metadata}->>'secondPaymentOf' is null`,
        ),
      )
      .orderBy(contributions.createdAt, contributions.id)
      .limit(1);
    await tx
      .update(contributions)
      .set({ metadata: sql`coalesce(${contributions.metadata}, '{}'::jsonb) || jsonb_build_object('secondPaymentOf', ${held?.id ?? null}::text)` })
      .where(eq(contributions.id, contributionId));
    return held?.id ?? null;
  });
}
