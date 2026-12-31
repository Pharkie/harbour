import { createHash } from "node:crypto";
import { and, eq, ne, sql, type SQL } from "drizzle-orm";
import type Stripe from "stripe";

import { db } from "../db/client.js";
import { UUID_RE } from "../lib/ids.js";
import { accreditationSubmissions, contributions, members, paymentDisputes } from "../db/schema/index.js";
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
// `metadata.refundUnconfirmed` holds each claim Stripe has not yet confirmed,
// its pennies keyed on the claim's id: what had gone back before it, plus how
// many of the row's claims have been released (`refundReleased`), so no two
// claims share an id or an idempotency key. It is written WITH the claim, so the
// event finds it in whichever order the two arrive, and with it the unconfirmed
// note, so a claim whose answer is never written never reads as "Paid".
// `metadata.refundUnanswered`
// is the pennies Stripe never confirmed, which the event tells the payer of.
//
// 🛑 STRIPE CAN ACCEPT A REFUND AND NOT MAKE IT. A `pending` one is held as
// unconfirmed (`metadata.refundPending`, so `charge.refunded` does not finish
// it) until `refund.updated` says it went (`refundSettled`). A failed one, at
// once or weeks later, is released (`releaseFailedRefund`) and remembered
// (`refundFailed`, refund id to claim id), which makes every later delivery,
// and our own write if it comes second, do nothing.
//
// A claim whose event never arrives is read from Stripe at night
// (refund-sweep.ts); `metadata.refundClaimedAt`, claim id to time, says how
// long each has waited.
//
// `metadata.refundOwed` is the pennies a "refund owed or FAILED" note is about.
// A refund made OUTSIDE Harbour counts against it and clears the note once
// covered; Harbour's own refunds are each for something else and do not.

/** `refund_note` from the claim until Stripe's answer is written; `charge.refunded`
 *  clears one that never was. */
export const UNCONFIRMED_REFUND_NOTE = "Refund unconfirmed: Stripe did not answer. Check this payment in Stripe.";

/** `refund_note` for a refund Stripe did not make. */
const failedRefundNote = (detail: string) => `Refund FAILED — needs manual attention in Stripe. ${detail}`.slice(0, 500);

/** Added to `metadata` in the same write as a new note: the pennies it is
 *  about. A note already there with no figure keeps none: it clears only once
 *  the row is covered in full. */
const owing = (pennies: number | SQL) => {
  const figure = sql`case when ${contributions.metadata}->>'refundOwed' is not null then (${contributions.metadata}->>'refundOwed')::int + ${pennies}::int when ${contributions.refundNote} is null or ${contributions.refundNote} = ${UNCONFIRMED_REFUND_NOTE} then ${pennies}::int end`;
  return sql`jsonb_strip_nulls(jsonb_build_object('refundOwed', ${figure}))`;
};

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
  action: "payment.refunded" | "payment.refund_failed" | "payment.refund_excess" = "payment.refunded",
): Promise<void> {
  let subjectLabel: string | null = null;
  if (c.memberId) {
    const [m] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email }).from(members).where(eq(members.id, c.memberId)).limit(1);
    if (m) subjectLabel = nameOf(m) || m.email;
  }
  await recordAudit({
    // Undefined when a job or webhook refunds; recordAudit then writes "Unknown".
    actor: opts.actor ?? null,
    action,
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
      .set({
        refundNote: "Refund owed — this payment was recorded by the office, so Stripe can't reverse it. Refund it the way it was taken, then mark it here.",
        // The figure, so that one place of several is not settled as the whole.
        metadata: sql`coalesce(${contributions.metadata}, '{}'::jsonb) || ${owing(opts.amountPennies ?? c.amountPennies)}`,
      })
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
    const owed = sql`least(${opts.amountPennies ?? c.amountPennies}::int, ${contributions.amountPennies} - coalesce(${contributions.refundAmountPennies}, 0))`;
    await db
      .update(contributions)
      .set({
        refundNote: "Refund owed — Stripe was not configured when this was cancelled.",
        metadata: sql`coalesce(${contributions.metadata}, '{}'::jsonb) || ${owing(owed)}`,
      })
      .where(eq(contributions.id, contributionId));
    return { ok: true, refunded: false, reason: "not_configured" };
  }

  // GUARD 1 — claim it, under the row's lock. What is left is the amount less
  // what has already gone back (here, or from the Stripe dashboard); a part
  // asked for is never more than that, and the whole of it stamps `refunded_at`,
  // which a second caller then finds and stops at.
  const claim = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ amountPennies: contributions.amountPennies, refundAmountPennies: contributions.refundAmountPennies, refundedAt: contributions.refundedAt, metadata: contributions.metadata })
      .from(contributions)
      .where(eq(contributions.id, contributionId))
      .for("update");
    if (!row || row.refundedAt) return null;
    const before = row.refundAmountPennies ?? 0;
    const take = Math.min(opts.amountPennies ?? Infinity, row.amountPennies - before);
    if (take <= 0) return null;
    const full = before + take >= row.amountPennies;
    const released = Number(row.metadata?.refundReleased ?? 0);
    const id = released ? `${before}-r${released}` : String(before);
    // 🛑 NOT THE REASON INTO `refund_note`. That column is what Sales lists as
    // "refund owed or failed" on any row still `succeeded`, and a part refunded
    // (one place of a booking for several) stays `succeeded`, so a reason there
    // listed a refund that went through as needing attention, for ever. Why it
    // was refunded is on the audit entry (`recordRefundAudit`) and the place.
    // Only "unconfirmed" goes there, until the answer is written.
    await tx
      .update(contributions)
      .set({
        refundAmountPennies: before + take,
        refundNote: sql`coalesce(${contributions.refundNote}, ${UNCONFIRMED_REFUND_NOTE})`,
        ...(full ? { refundedAt: new Date() } : {}),
        metadata: sql`coalesce(${contributions.metadata}, '{}'::jsonb) || jsonb_build_object('refundUnconfirmed', coalesce(${contributions.metadata}->'refundUnconfirmed', '{}'::jsonb) || jsonb_build_object(${id}::text, ${take}::int), 'refundClaimedAt', coalesce(${contributions.metadata}->'refundClaimedAt', '{}'::jsonb) || jsonb_build_object(${id}::text, ${new Date().toISOString()}::text))`,
      })
      .where(eq(contributions.id, contributionId));
    return { id, take };
  });
  if (!claim) return { ok: true, refunded: false, reason: "already_refunded" };
  const key = claim.id;
  // The other claims still unanswered once this one is, and the row without it.
  const others = sql`nullif(coalesce(${contributions.metadata}->'refundUnconfirmed', '{}'::jsonb) - ${key}::text, '{}'::jsonb)`;
  const answered = sql<Record<string, unknown>>`case when ${others} is null then coalesce(${contributions.metadata}, '{}'::jsonb) - 'refundUnconfirmed' else ${contributions.metadata} || jsonb_build_object('refundUnconfirmed', ${others}) end`;

  let refundId: string;
  let refundStatus: string | null | undefined;
  try {
    ({ id: refundId, status: refundStatus } = await getStripe().refunds.create(
      { payment_intent: c.paymentIntentId, amount: claim.take, reason: "requested_by_customer", metadata: { harbour_contribution: contributionId, harbour_claim: key } },
      // GUARD 2 — Stripe de-duplicates on this key, so even a racing retry that
      // slipped past the claim returns the SAME refund instead of a second one.
      // The first refund of a row keeps the key it always had; a later claim is
      // keyed on its own id, so a refusal Stripe has cached, or another part's
      // refund, is never replayed for it.
      // ONE ATTEMPT (stripe-client.ts): a refusal is then the answer to the only
      // request sent, so releasing the claim on it is safe. A lost connection
      // stays unanswered, for `charge.refunded` or the nightly read.
      { idempotencyKey: key === "0" ? `harbour-refund-${contributionId}` : `harbour-refund-${contributionId}-after-${key}`, maxNetworkRetries: 0 },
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
      // An event got here first: it was made, or it failed.
      if (await hasFailed(null)) return { ok: false, reason: "error", detail };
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
        metadata: sql`(${answered}) || jsonb_build_object('refundReleased', coalesce((${contributions.metadata}->>'refundReleased')::int, 0) + 1) || ${owing(claim.take)}`,
        refundAmountPennies: sql`nullif(coalesce(${contributions.refundAmountPennies}, 0) - ${claim.take}, 0)`,
        refundNote: failedRefundNote(detail),
      })
      .where(eq(contributions.id, contributionId));
    await rereadRefunds();
    return { ok: false, reason: "error", detail };
  }

  if (refundStatus === "failed" || refundStatus === "canceled") {
    const detail = `Stripe: the refund ${refundStatus}.`;
    await releaseFailedRefund({ paymentIntentId: c.paymentIntentId, refundId, amountPennies: claim.take, contributionId, claimId: key, reason: detail });
    await rereadRefunds();
    return { ok: false, reason: "error", detail };
  }
  if (refundStatus === "pending" || refundStatus === "requires_action") return pending(refundId, `Stripe: the refund is ${refundStatus}.`);

  return recorded(refundId);

  /** A `charge.refunded` that arrived while a claim since released was held
   *  found nothing new, so ask Stripe what is refunded. Best-effort. */
  async function rereadRefunds() {
    try {
      const { reconcileRefunds } = await import("./stripe-settlement.js");
      await reconcileRefunds(c!.paymentIntentId!, 0);
    } catch (err) {
      console.warn(`[stripe] could not re-read refunds on ${c!.paymentIntentId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Whether an event has already released this claim as failed. */
  async function hasFailed(id: string | null): Promise<boolean> {
    const [row] = await db.select({ metadata: contributions.metadata }).from(contributions).where(eq(contributions.id, contributionId));
    const failed = (row?.metadata?.refundFailed ?? {}) as Record<string, string>;
    return Object.entries(failed).some(([refund, claimId]) => refund === id || claimId === key);
  }

  /** Accepted, and the money has not moved yet: held as unconfirmed until
   *  `refund.updated` or `refund.failed` says what became of it. */
  async function pending(id: string, detail: string): Promise<RefundOutcome> {
    try {
      const state = await db.transaction(async (tx) => {
        const [row] = await tx.select({ metadata: contributions.metadata, refundNote: contributions.refundNote }).from(contributions).where(eq(contributions.id, contributionId)).for("update");
        const meta = row!.metadata ?? {};
        if ((meta.refundFailed as Record<string, string> | undefined)?.[id] !== undefined) return "failed";
        if ((meta.refundSettled as Record<string, string> | undefined)?.[id] !== undefined) return "made";
        await tx
          .update(contributions)
          .set({
            // `charge.refunded` may have finished it before this reply.
            status: "succeeded",
            refundNote: row!.refundNote ?? UNCONFIRMED_REFUND_NOTE,
            stripeRefundId: id,
            metadata: {
              ...meta,
              refundUnconfirmed: { ...(meta.refundUnconfirmed as object | undefined), [key]: claim!.take },
              refundPending: { ...(meta.refundPending as object | undefined), [id]: key },
              refundUnanswered: Number(meta.refundUnanswered ?? 0) + claim!.take,
            },
          })
          .where(eq(contributions.id, contributionId));
        return "waiting";
      });
      if (state === "failed") return { ok: false, reason: "error", detail };
      if (state === "made") return recorded(id);
    } catch (e) {
      console.error(`[stripe] pending refund ${id} was not recorded on ${contributionId}`, e);
    }
    return { ok: false, reason: "unconfirmed", detail };
  }

  /** The money has gone back, so nothing from here on is a failed write of the
   *  refund, unless Stripe's own event has already said it failed. */
  async function recorded(id: string | null): Promise<RefundOutcome> {
    const take = claim!.take;
    try {
      // A row covered in full owes nothing, so an earlier "refund owed" goes. A
      // part leaves it: what is owed was for something else. Nor is a row
      // finished while another claim on it is unconfirmed. Covered is read off
      // the row as it stands: another part may have been released since.
      const done = sql`${contributions.refundAmountPennies} >= ${contributions.amountPennies} and ${others} is null`;
      const written = await db
        .update(contributions)
        .set({
          status: sql`case when ${done} then 'refunded' else ${contributions.status} end`,
          // A part made leaves an earlier "owed", and drops the claim's own
          // "unconfirmed" once no other claim is waiting.
          refundNote: sql`case when ${done} or (${others} is null and ${contributions.refundNote} = ${UNCONFIRMED_REFUND_NOTE}) then null else ${contributions.refundNote} end`,
          ...(id ? { stripeRefundId: id } : {}),
          metadata: sql`case when ${done} then (${answered}) - 'refundOwed' else ${answered} end`,
        })
        .where(and(eq(contributions.id, contributionId), sql`${contributions.metadata}->'refundFailed'->>${id ?? ""}::text is null`))
        .returning({ id: contributions.id });
      if (!written.length) return { ok: false, reason: "error", detail: "Stripe: the refund failed." };
      await recordRefundAudit(c!, take, id, opts);
    } catch (e) {
      console.error(`[stripe] refund ${id ?? ""} was made but not recorded on ${contributionId}; charge.refunded finishes it`, e);
    }
    return { ok: true, refunded: true, amountPennies: take, refundId: id };
  }
}

/** Every refund on a payment, through every page. */
export async function everyRefund(paymentIntentId: string, timeout: number): Promise<Stripe.Refund[]> {
  const all: Stripe.Refund[] = [];
  for (;;) {
    const after = all.at(-1)?.id;
    const page = await getStripe().refunds.list({ payment_intent: paymentIntentId, limit: 100, ...(after ? { starting_after: after } : {}) }, { timeout, maxNetworkRetries: 1 });
    all.push(...page.data);
    if (!page.has_more) return all;
    if (!page.data.length) throw new Error(`Stripe gave an empty page of refunds for ${paymentIntentId} and said there are more`);
  }
}

/**
 * What Stripe says has gone back on a payment: its refunds that are neither
 * failed nor canceled. Read where one has failed, because a `charge.refunded`
 * sent before the failure still counts it.
 */
export async function liveRefundedPennies(paymentIntentId: string): Promise<number> {
  const all = await everyRefund(paymentIntentId, 5000);
  return all.reduce((sum, r) => sum + (r.status === "failed" || r.status === "canceled" ? 0 : r.amount), 0);
}

export type RefundEvent = { paymentIntentId: string; refundId: string; amountPennies: number; contributionId: string | null; claimId: string | null; reason: string | null };

const without = (map: unknown, key: string): Record<string, unknown> | undefined => {
  const { [key]: _, ...rest } = (map ?? {}) as Record<string, unknown>;
  return Object.keys(rest).length ? rest : undefined;
};

/**
 * A refund Stripe did not make, after all: the money counts as not refunded
 * again and the row says so to the office. Once per refund id, in any order
 * with our own write and with `charge.refunded`. No email: the office does the
 * telling.
 *
 * Harbour's own refunds name their row. Another (Dashboard) takes back only
 * what the rows carry beyond what Stripe now holds, so one never recorded takes
 * back nothing and Harbour's real refunds stay.
 *
 * `claimedOnly` is for a claim Stripe never received (refund-sweep.ts): it
 * releases nothing unless the claim is still waiting, under the lock.
 */
export async function releaseFailedRefund(r: RefundEvent, claimedOnly = false): Promise<number> {
  let released: { row: { id: string; memberId: string | null; type: string; amountPennies: number }; pennies: number } | null = null;
  const changed = await db.transaction(async (tx) => {
    const rows = await tx.select().from(contributions).where(eq(contributions.stripePaymentIntentId, r.paymentIntentId)).orderBy(contributions.id).for("update");
    if (!rows.length || rows.some((x) => (x.metadata?.refundFailed as Record<string, string> | undefined)?.[r.refundId] !== undefined)) return 0;
    const carried = (x: (typeof rows)[number]) => x.refundAmountPennies ?? 0;
    // What of it Stripe was ever asked for (refund-settle.ts).
    const viaStripe = (x: (typeof rows)[number]) => carried(x) - Number(x.metadata?.refundElsewhere ?? 0);
    const takes = new Map<string, number>();
    let target = rows.find((x) => x.id === r.contributionId);
    if (claimedOnly && ((target?.metadata?.refundUnconfirmed as Record<string, number> | undefined)?.[r.claimId!] === undefined || Object.values((target!.metadata!.refundPending ?? {}) as Record<string, string>).includes(r.claimId!))) return 0;
    if (target) {
      takes.set(target.id, Math.min(r.amountPennies, viaStripe(target)));
    } else {
      const lost = await tx.select({ amount: paymentDisputes.amountPennies }).from(paymentDisputes).where(and(eq(paymentDisputes.paymentIntentId, r.paymentIntentId), eq(paymentDisputes.outcome, "lost")));
      const excess = rows.reduce((a, x) => a + viaStripe(x), 0) - lost.reduce((a, x) => a + x.amount, 0) - (await liveRefundedPennies(r.paymentIntentId));
      let left = Math.max(0, Math.min(excess, r.amountPennies));
      for (const x of [...rows].sort((a, b) => viaStripe(b) - viaStripe(a))) {
        const take = Math.min(left, viaStripe(x));
        if (take > 0) takes.set(x.id, take);
        left -= take;
      }
      target = rows.find((x) => takes.has(x.id)) ?? [...rows].sort((a, b) => b.amountPennies - carried(b) - (a.amountPennies - carried(a)))[0]!;
    }
    for (const x of rows) {
      if (x.id !== target.id && !takes.has(x.id)) continue;
      const take = takes.get(x.id) ?? 0;
      const meta: Record<string, unknown> = { ...x.metadata };
      const claimId = x.id === r.contributionId ? r.claimId : null;
      const set = (key: string, value: unknown) => (value ? (meta[key] = value) : delete meta[key]);
      if (claimId && (meta.refundUnconfirmed as Record<string, number> | undefined)?.[claimId] !== undefined) {
        const others = without(meta.refundUnconfirmed, claimId);
        set("refundUnconfirmed", others);
        // Never more to tell the payer of than is still unconfirmed.
        set("refundUnanswered", Math.min(Number(meta.refundUnanswered ?? 0), Object.values((others ?? {}) as Record<string, number>).reduce((a, p) => a + p, 0)));
      }
      set("refundPending", without(meta.refundPending, r.refundId));
      set("refundSettled", without(meta.refundSettled, r.refundId));
      meta.refundFailed = { ...(meta.refundFailed as object | undefined), [r.refundId]: claimId ?? "" };
      if (take) meta.refundReleased = Number(meta.refundReleased ?? 0) + 1;
      if (x.id === target.id) released = { row: x, pennies: take || r.amountPennies };
      // What is owed: what was taken back, or, where nothing was recorded, the refund.
      const owed = take || (takes.size ? 0 : Math.min(r.amountPennies, x.amountPennies - carried(x)));
      if (meta.refundOwed !== undefined) meta.refundOwed = Number(meta.refundOwed) + owed;
      else if (owed && (x.refundNote === null || x.refundNote === UNCONFIRMED_REFUND_NOTE)) meta.refundOwed = owed;
      await tx
        .update(contributions)
        .set({
          ...(take ? { status: "succeeded" as const, refundedAt: null, refundAmountPennies: carried(x) - take || null } : {}),
          refundNote: failedRefundNote(r.reason ?? "Stripe: the refund failed."),
          metadata: meta,
        })
        .where(eq(contributions.id, x.id));
    }
    return Math.max(1, takes.size);
  });
  // Outside the transaction: a failed write of the trail never undoes the release.
  const done = released as { row: { id: string; memberId: string | null; type: string; amountPennies: number }; pennies: number } | null;
  if (done) await recordRefundAudit(done.row, done.pennies, r.refundId, { note: r.reason ?? undefined }, "payment.refund_failed");
  return changed;
}

/**
 * `refund.updated` says a refund went through. It matters only for one Harbour
 * holds as pending or unconfirmed; then the caller re-reads Stripe's total,
 * which finishes the row and tells the payer. True when that re-read is due,
 * and again on a redelivery, in case the last one failed.
 */
export async function settleRefund(r: RefundEvent): Promise<boolean> {
  const found = await db.transaction(async (tx) => {
    const rows = await tx.select().from(contributions).where(eq(contributions.stripePaymentIntentId, r.paymentIntentId)).orderBy(contributions.id).for("update");
    const held = (x: (typeof rows)[number], key: string) => (x.metadata?.[key] as Record<string, unknown> | undefined)?.[r.refundId] as string | undefined;
    if (rows.some((x) => held(x, "refundFailed") !== undefined)) return null;
    if (rows.some((x) => held(x, "refundSettled") !== undefined)) return { row: null };
    const row = rows.find((x) => held(x, "refundPending") !== undefined)
      ?? rows.find((x) => x.id === r.contributionId && r.claimId && (x.metadata?.refundUnconfirmed as Record<string, number> | undefined)?.[r.claimId] !== undefined);
    if (!row) return null;
    const meta: Record<string, unknown> = { ...row.metadata, refundSettled: { ...(row.metadata?.refundSettled as object | undefined), [r.refundId]: held(row, "refundPending") ?? r.claimId } };
    const wasPending = held(row, "refundPending") !== undefined;
    // Its own entry is written below, so `charge.refunded` writes no second.
    if (wasPending) meta.refundLogged = Number(meta.refundLogged ?? 0) + r.amountPennies;
    const rest = without(meta.refundPending, r.refundId);
    if (rest) meta.refundPending = rest;
    else delete meta.refundPending;
    await tx.update(contributions).set({ metadata: meta }).where(eq(contributions.id, row.id));
    return { row: wasPending ? row : null };
  });
  if (!found) return false;
  if (found.row) await recordRefundAudit(found.row, r.amountPennies, r.refundId, {});
  return true;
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
