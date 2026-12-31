import { eq, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { contributions, giftAidDeclarations, members } from "../db/schema/index.js";
import { UUID_RE } from "../lib/ids.js";
import { pounds } from "../lib/format.js";
import { nameOf } from "../lib/member-name.js";
import { amountEditable, MAX_SETTLE_REASON, outstandingRefund, refundStateOf, SETTLED_OUTCOME_LABEL, type RefundSettled, type SettledOutcome } from "../lib/refund-state.js";

import { recordAudit, resolveActor } from "./audit.js";
import { assertCan, assertNotViaKey, ServiceError, type Actor } from "./authz.js";
import { settlePayment } from "./refund-sweep.js";
import { isStripeConfigured } from "./stripe-client.js";
import { everyRefund } from "./stripe-refunds.js";

/** Longer than a `refunds.create` can take to answer. */
const IN_FLIGHT_MS = 5 * 60_000;

const STILL_PROCESSING = "Stripe is still processing this refund. Try again once it has finished.";

type Given = { outcome?: unknown; reason?: unknown };

function givenAnswer(input: Given): { outcome: SettledOutcome; reason: string } {
  const outcome = input.outcome as SettledOutcome;
  if (outcome !== "refunded" && outcome !== "not_due") throw new ServiceError("invalid", "Choose what happened to the money.");
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!reason) throw new ServiceError("invalid", "Give a reason.");
  if (reason.length > MAX_SETTLE_REASON) throw new ServiceError("invalid", `Keep the reason under ${MAX_SETTLE_REASON} characters.`);
  return { outcome, reason };
}

const settledOf = (metadata: Record<string, unknown> | null) => metadata?.refundSettledByHand as RefundSettled | undefined;
const alreadySettled = (s: RefundSettled) => new ServiceError("invalid", `Already settled by ${s.by}.`);

async function trailSettled(actor: Actor, id: string, row: { memberId: string | null; type: string }, pennies: number, detail: Record<string, string>) {
  let subjectLabel: string | null = null;
  if (row.memberId) {
    const [m] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email }).from(members).where(eq(members.id, row.memberId));
    if (m) subjectLabel = nameOf(m) || m.email;
  }
  await recordAudit({
    actor,
    action: "payment.refund_settled",
    subjectId: row.memberId,
    subjectLabel,
    detail: { amount: pounds(pennies), what: row.type, ...detail, contributionId: id },
  });
}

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
export async function markRefundSettled(actor: Actor, id: string, input: Given & { pennies?: unknown; amount?: unknown }, now: Date = new Date()): Promise<void> {
  assertCan(actor, "money", "edit");
  assertNotViaKey(actor);
  const { outcome, reason } = givenAnswer(input);
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "No such payment.");
  const [found] = await db.select({ intent: contributions.stripePaymentIntentId, note: contributions.refundNote, status: contributions.status, metadata: contributions.metadata }).from(contributions).where(eq(contributions.id, id));
  if (!found) throw new ServiceError("not_found", "No such payment.");
  const before = settledOf(found.metadata);
  if (!refundStateOf(found.note, found.status)) {
    if (before) throw alreadySettled(before);
    throw new ServiceError("invalid", "No refund is waiting on this payment.");
  }

  if (found.intent && isStripeConfigured()) {
    let pending: boolean;
    try {
      pending = (await everyRefund(found.intent, 5000)).some((f) => f.status === "pending" || f.status === "requires_action");
      if (!pending) await settlePayment(found.intent, now, true);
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
    if (!row || !state) {
      // Someone else got there first; else Stripe's own record has just
      // cleared it, and there is nothing left for anyone to say.
      const by = row && settledOf(row.metadata);
      if (by && by.at !== before?.at) throw alreadySettled(by);
      return null;
    }
    const meta: Record<string, unknown> = { ...row.metadata };
    const claims = Object.keys((meta.refundUnconfirmed ?? {}) as Record<string, number>);
    const made = claims.map((claim) => (meta.refundClaimedAt as Record<string, string> | undefined)?.[claim] ?? "");
    const inFlight = made.some((at) => now.getTime() - Date.parse(at) < IN_FLIGHT_MS);
    if (meta.refundPending !== undefined || inFlight) throw new ServiceError("invalid", STILL_PROCESSING);

    const due = outstandingRefund(row, state);
    const { claimed } = due;
    let { owed } = due;
    if (input.pennies !== owed + claimed) throw new ServiceError("invalid", `The amount is now ${pounds(owed + claimed)}. Check it and try again.`);
    if (amountEditable(row, state)) {
      const amount = input.amount;
      if (typeof amount !== "number" || !Number.isInteger(amount) || amount < 1 || amount > owed) throw new ServiceError("invalid", `Enter an amount up to ${pounds(owed)}.`);
      owed = amount;
    }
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
    meta.refundSettledByHand = { at: now.toISOString(), by: actorLabel, outcome, reason, pennies, claimed: claims.length > 0 } satisfies RefundSettled;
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

  await trailSettled(actor, id, done, done.pennies, { outcome: SETTLED_OUTCOME_LABEL[outcome], reason });
}

/**
 * Put a wrong answer right: the other outcome, or another reason, for the same
 * pennies. A gift in a filed claim can only go to "refunded", which lists it as
 * refunded after claiming.
 */
export async function changeRefundSettled(actor: Actor, id: string, input: Given, now: Date = new Date()): Promise<void> {
  assertCan(actor, "money", "edit");
  assertNotViaKey(actor);
  const { outcome, reason } = givenAnswer(input);
  if (!UUID_RE.test(id)) throw new ServiceError("not_found", "No such payment.");
  const { actorLabel } = await resolveActor(actor);
  const done = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(contributions).where(eq(contributions.id, id)).for("update");
    const was = row && settledOf(row.metadata);
    if (!row || !was || refundStateOf(row.refundNote, row.status)) throw new ServiceError("invalid", "There is nothing settled to change on this payment.");
    if (was.outcome === outcome && was.reason === reason) return null;
    const meta: Record<string, unknown> = { ...row.metadata, refundSettledByHand: { at: now.toISOString(), by: actorLabel, outcome, reason, pennies: was.pennies, claimed: was.claimed } satisfies RefundSettled };
    const money: Partial<typeof contributions.$inferInsert> = {};
    if (was.outcome !== outcome) {
      const [filed] = await tx.select({ claim: giftAidDeclarations.claimId }).from(giftAidDeclarations).where(eq(giftAidDeclarations.contributionId, id));
      if (filed?.claim && outcome === "not_due") throw new ServiceError("invalid", "This gift is in a filed Gift Aid claim, so it can’t be changed.");
      const sign = outcome === "refunded" ? 1 : -1;
      // What Stripe refunded on top, found to have no room: that stays refunded.
      const excess = Number(meta.refundExcess ?? 0);
      const stripes = sign < 0 ? Math.min(was.pennies, excess) : 0;
      const after = Math.max(0, (row.refundAmountPennies ?? 0) + sign * was.pennies + stripes);
      if (after > row.amountPennies) throw new ServiceError("invalid", `There isn’t ${pounds(was.pennies)} left on this payment.`);
      meta.refundElsewhere = Math.max(0, Number(meta.refundElsewhere ?? 0) + sign * was.pennies);
      if (sign < 0 && excess > stripes) meta.refundExcess = excess - stripes;
      else delete meta.refundExcess;
      // As in settling: a released claim's key is never used again.
      if (sign < 0 && was.claimed) meta.refundReleased = Number(meta.refundReleased ?? 0) + 1;
      const full = after >= row.amountPennies;
      money.status = full ? "refunded" : "succeeded";
      money.refundedAt = full ? (row.refundedAt ?? now) : null;
      money.refundAmountPennies = after || null;
    }
    await tx.update(contributions).set({ ...money, metadata: meta }).where(eq(contributions.id, id));
    return { memberId: row.memberId, type: row.type, pennies: was.pennies, was: was.outcome };
  });
  if (!done) return;
  await trailSettled(actor, id, done, done.pennies, { outcome: SETTLED_OUTCOME_LABEL[outcome], was: SETTLED_OUTCOME_LABEL[done.was], reason });
}
