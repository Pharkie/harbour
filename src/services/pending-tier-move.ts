import { and, eq, gt, inArray, isNotNull, lt, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { members, membershipTiers, memberships } from "../db/schema/index.js";
import { nameOf } from "../lib/member-name.js";
import { recordAudit } from "./audit.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { currentMembershipFirst } from "./membership-check.js";
import { recordTierChange, type TierHistoryTx } from "./membership-tier-history.js";
import { MEMBERSHIP_GRACE_DAYS } from "./lapse-memberships.js";
import { NO_PENDING_MOVE } from "./pending-tier-columns.js";
import { closeEarlierMembershipCheckout, isStripeConfigured, updateSubscriptionTier } from "./stripe.js";

// A staff move OFF a student tier waits for the renewal date
// (`changeMembershipTier` schedules it). The membership keeps `pending_tier_id`
// and `pending_tier_after`, the period end it waits for. It applies once
// `current_period_end` has moved past that: a renewal was paid, by Stripe's
// invoice (`renew_membership`) or by hand, which the nightly job catches.
//
// 🛑 THE STRIPE PRICE IS SWAPPED WHEN THE MOVE IS SCHEDULED, NOT WHEN IT
// APPLIES. The renewal invoice is created and paid before the webhook that
// applies the move arrives, so a swap at the move would bill the renewal at
// the student price. The swap carries no proration, so nothing is charged
// today. Cancelling the move swaps it back, to the Price it was on.
//
// 🛑 WHILE A MOVE WAITS, EVERY PATH THAT PRICES THE RENEWAL READS THE PENDING
// TIER (`renewalTierId`, pending-tier-columns.ts): card capture (`start_autorenewal`), "Renew now"
// (`startJoin`, and so the late `activate_membership`), the renewal reminders,
// /account's "Renews as" row and the annual round's payment step. Most members
// at cut-over have no subscription, so a Price swap alone would reach few.


/** Who the tier-change history names when a job, not a person, applies a move. */
const SYSTEM: Actor = { role: "superadmin" };

export type AppliedMove = { memberId: string; fromName: string; toName: string };

/**
 * Move one membership onto its pending tier now. Returns null when nothing is
 * waiting (or it was applied a moment ago by another delivery).
 *
 * `actor` is the staff member who pressed "Apply now", or null for the renewal
 * that applies it. Pending equal to the current tier clears and returns null;
 * a destination withdrawn meanwhile drops the move.
 */
export async function applyPendingTierMove(membershipId: string, opts: { actor?: Actor; now?: Date } = {}): Promise<AppliedMove | null> {
  const result = await db.transaction((tx) => applyPendingTierMoveInTransaction(tx, membershipId, opts));
  return completePendingTierMove(result);
}

type MoveResult =
  | { kind: "dropped"; memberId: string; toName: string }
  | (AppliedMove & { kind: "moved"; actor: Actor; subscriptionId: string | null; stripePriceId: string | null });

/** The tier and its history commit together, including when a paid Checkout
 *  first attaches the subscription. Stripe and audit follow the commit. */
export async function applyPendingTierMoveInTransaction(tx: TierHistoryTx, membershipId: string, opts: { actor?: Actor; now?: Date; expectedPendingId?: string } = {}): Promise<MoveResult | null> {
  const now = opts.now ?? new Date();
  const to = membershipTiers;
  const [row] = await tx
    .select({
      memberId: memberships.memberId,
      subscriptionId: memberships.stripeSubscriptionId,
      pendingId: memberships.pendingTierId,
      fromTierId: memberships.tierId,
    })
    .from(memberships)
    .where(and(eq(memberships.id, membershipId), isNotNull(memberships.pendingTierId), opts.expectedPendingId ? eq(memberships.pendingTierId, opts.expectedPendingId) : undefined))
    .for("update")
    .limit(1);
  if (!row?.pendingId) return null;
  // Already on it (a path that wrote the tier itself): nothing left to move.
  if (row.pendingId === row.fromTierId) {
    await tx.update(memberships).set(NO_PENDING_MOVE).where(and(eq(memberships.id, membershipId), eq(memberships.pendingTierId, row.pendingId)));
    return null;
  }
  const [[from], [dest]] = await Promise.all([
    tx.select({ name: membershipTiers.name }).from(membershipTiers).where(eq(membershipTiers.id, row.fromTierId)).limit(1),
    tx.select({ name: to.name, stripePriceId: to.stripePriceId, active: to.active, archivedAt: to.archivedAt }).from(to).where(eq(to.id, row.pendingId)).limit(1),
  ]);
  if (!from || !dest) return null;
  // A tier withdrawn since the move was made receives nobody: the move is
  // dropped and they stay where they are, for the office to see.
  if (!dest.active || dest.archivedAt != null) {
    const cleared = await tx
      .update(memberships)
      .set(NO_PENDING_MOVE)
      .where(and(eq(memberships.id, membershipId), eq(memberships.pendingTierId, row.pendingId)))
      .returning({ id: memberships.id });
    return cleared.length ? { kind: "dropped", memberId: row.memberId, toName: dest.name } : null;
  }

  const actor = opts.actor ?? SYSTEM;
  const context = opts.actor ? `${from.name} → ${dest.name}, moved ahead of the renewal date.` : `${from.name} → ${dest.name}, as scheduled, at their renewal.`;
  // Guarded on the pending id, so two deliveries cannot both move them.
  const rows = await tx
    .update(memberships)
    .set({ tierId: row.pendingId, ...NO_PENDING_MOVE, updatedAt: now })
    .where(and(eq(memberships.id, membershipId), eq(memberships.pendingTierId, row.pendingId)))
    .returning({ id: memberships.id });
  if (!rows.length) return null;
  await recordTierChange(tx, actor, { memberId: row.memberId, membershipId, fromTierId: row.fromTierId, toTierId: row.pendingId, reason: "change", context, changedAt: now });
  return { kind: "moved", memberId: row.memberId, fromName: from.name, toName: dest.name, actor, subscriptionId: row.subscriptionId, stripePriceId: dest.stripePriceId };
}

/** Record the consequences of a committed move, outside its transaction. */
export async function completePendingTierMove(result: MoveResult | null): Promise<AppliedMove | null> {
  if (!result) return null;
  if (result.kind === "dropped") {
    await recordAudit({ actor: null, action: "member.tier_move_dropped", subjectId: result.memberId, detail: { to: result.toName, why: "the tier is no longer offered" } });
    return null;
  }
  const detail: Record<string, string> = { from: result.fromName, to: result.toName, scheduled: "applied" };
  // Re-sent at the renewal too: a swap Stripe refused at scheduling is mended
  // for the year after, and one it took is unchanged (no proration).
  if (result.subscriptionId && result.stripePriceId && isStripeConfigured()) {
    try {
      await updateSubscriptionTier(result.subscriptionId, result.stripePriceId);
    } catch (e) {
      detail.stripe = e instanceof Error ? e.message : "refused";
    }
  }
  await recordAudit({ actor: result.actor, action: "member.tier_changed", subjectId: result.memberId, detail });
  return { memberId: result.memberId, fromName: result.fromName, toName: result.toName };
}

/** Every waiting move whose renewal has been paid. One membership when
 *  `membershipId` is given (the settlement that has just written the date). */
export async function applyDueTierMoves(opts: { membershipId?: string; subscriptionId?: string; now?: Date } = {}): Promise<number> {
  const rows = await db
    .select({ id: memberships.id })
    .from(memberships)
    .where(
      and(
        isNotNull(memberships.pendingTierId),
        inArray(memberships.status, ["active", "cancelled"]),
        gt(memberships.currentPeriodEnd, memberships.pendingTierAfter),
        opts.membershipId ? eq(memberships.id, opts.membershipId) : undefined,
        opts.subscriptionId ? eq(memberships.stripeSubscriptionId, opts.subscriptionId) : undefined,
      ),
    );
  let n = 0;
  // One bad row must not stop the rest, nor the nightly lapse run after it.
  for (const r of rows) {
    try {
      if (await applyPendingTierMove(r.id, { now: opts.now })) n += 1;
    } catch (e) {
      console.error(`[tier-move] membership ${r.id} not moved`, e);
    }
  }
  return n;
}

/** A lapsed membership drops its waiting move: the member did not renew, so
 *  there is no renewal for it to wait for. A cancelled one (auto-renewal
 *  turned off) keeps it through the same grace a manual payer gets before
 *  lapsing, then drops it. Turning auto-renewal back on before the end keeps
 *  the move for that renewal; a renewal by hand after the end is a fresh
 *  join, on the tier they choose. */
export async function dropEndedTierMoves(now: Date = new Date()): Promise<number> {
  const rows = await db
    .select({ id: memberships.id, memberId: memberships.memberId, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, to: membershipTiers.name })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.pendingTierId))
    .where(
      and(
        isNotNull(memberships.pendingTierId),
        or(
          eq(memberships.status, "lapsed"),
          and(
            eq(memberships.status, "cancelled"),
            or(sql`${memberships.currentPeriodEnd} is null`, lt(memberships.currentPeriodEnd, new Date(now.getTime() - MEMBERSHIP_GRACE_DAYS * 86_400_000))),
          ),
        ),
      ),
    );
  if (!rows.length) return 0;
  await db
    .update(memberships)
    .set(NO_PENDING_MOVE)
    .where(inArray(memberships.id, rows.map((r) => r.id)));
  for (const r of rows) {
    await recordAudit({ actor: null, action: "member.tier_move_dropped", subjectId: r.memberId, subjectLabel: nameOf(r), detail: { to: r.to, why: "their membership ended before the renewal" } });
  }
  return rows.length;
}

async function waitingMove(memberId: string, now: Date) {
  const [row] = await db
    .select({
      membershipId: memberships.id,
      subscriptionId: memberships.stripeSubscriptionId,
      pendingId: memberships.pendingTierId,
      priorPriceId: memberships.pendingTierPriorPriceId,
      fromName: membershipTiers.name,
      fromPriceId: membershipTiers.stripePriceId,
    })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(eq(memberships.memberId, memberId))
    .orderBy(currentMembershipFirst(now))
    .limit(1);
  if (!row?.pendingId) throw new ServiceError("not_found", "No tier change is waiting for this person.");
  const [dest] = await db.select({ name: membershipTiers.name }).from(membershipTiers).where(eq(membershipTiers.id, row.pendingId)).limit(1);
  return { ...row, pendingId: row.pendingId, toName: dest?.name ?? "the new tier" };
}

/** Clear the move `pendingId` names, and say whether it was still waiting.
 *  Guarded on that id: a renewal that applied it a moment ago wins, and the
 *  caller swaps no Price back under a member now on the new tier. */
export async function takeBackMove(membershipId: string, pendingId: string): Promise<boolean> {
  const cleared = await db
    .update(memberships)
    .set({ ...NO_PENDING_MOVE, updatedAt: new Date() })
    .where(and(eq(memberships.id, membershipId), eq(memberships.pendingTierId, pendingId)))
    .returning({ id: memberships.id });
  return cleared.length > 0;
}

/**
 * 🛑 THE MEMBER'S OPEN MEMBERSHIP CHECKOUT IS CLOSED BEFORE STAFF MOVE, OR TAKE
 * BACK A MOVE OF, THEIR TIER, as `startJoin` closes one before opening another.
 * Left open (Renew now, say), paying it would write its tier over the change
 * with no tier-change row. One paid meanwhile has just been settled, so what
 * the caller read is stale: refuse, and the next try reads the settled record.
 * Stripe unreachable says nothing about the page.
 */
export async function closeOpenCheckoutOrRefuse(memberId: string): Promise<void> {
  const earlier = await closeEarlierMembershipCheckout(memberId);
  if (earlier === "paid") throw new ServiceError("invalid", "They had just paid for their membership, so their record has changed. Open it again and check the tier before changing it.");
  if (earlier === "unknown") throw new ServiceError("invalid", "Stripe could not be reached to close their open payment page. Try again shortly.");
}

/** Take back a waiting move: they stay on their tier, and the subscription goes
 *  back to the Price it was on (no proration), so the renewal bills what it
 *  always did. */
export async function cancelPendingTierMove(actor: Actor, memberId: string, opts: { now?: Date } = {}): Promise<{ fromTier: string; toTier: string; summary: string }> {
  assertSection(actor, "people", "write");
  await closeOpenCheckoutOrRefuse(memberId);
  const w = await waitingMove(memberId, opts.now ?? new Date());
  if (!(await takeBackMove(w.membershipId, w.pendingId))) throw new ServiceError("invalid", "That change has already been made.");
  const backTo = w.priorPriceId ?? w.fromPriceId;
  let summary = `The move to ${w.toName} is cancelled. They stay on ${w.fromName}.`;
  const detail: Record<string, string> = { from: w.fromName, to: w.toName };
  if (w.subscriptionId && backTo && isStripeConfigured()) {
    try {
      await updateSubscriptionTier(w.subscriptionId, backTo);
    } catch (e) {
      summary += ` Stripe wouldn't take the old price back (${e instanceof Error ? e.message : "unknown error"}), so the billing side needs a human.`;
      detail.stripe = "refused";
    }
  }
  await recordAudit({ actor, action: "member.tier_move_cancelled", subjectId: memberId, detail });
  return { fromTier: w.fromName, toTier: w.fromName, summary };
}

/** "Apply now": the rare case where staff want the move immediately. */
export async function applyPendingTierMoveNow(actor: Actor, memberId: string, opts: { now?: Date } = {}): Promise<{ ok: true; fromTier: string; toTier: string; summary: string }> {
  assertSection(actor, "people", "write");
  const now = opts.now ?? new Date();
  const w = await waitingMove(memberId, now);
  const done = await applyPendingTierMove(w.membershipId, { actor, now });
  if (!done) throw new ServiceError("invalid", "That change has already been made.");
  return { ok: true, fromTier: done.fromName, toTier: done.toName, summary: `${done.fromName} → ${done.toName}. The new rate applies from their next renewal.` };
}
