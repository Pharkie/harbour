import { db } from "../db/client.js";
import { membershipTierChanges, type TierChangeRecordReason } from "../db/schema/index.js";
import { resolveActor } from "./audit.js";
import { type Actor } from "./authz.js";

// Provenance for tier changes: where each member came from, written at the
// moment they were moved.
//
// 🛑 THIS FUNCTION THROWS, unlike `recordAudit`, which swallows. It takes the
// transaction that moves the tier, so either the member's tier moved AND we know
// where from, or neither happened.

/** A transaction handle, so the provenance row commits with the move it records. */
export type TierHistoryTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type TierChangeInput = {
  memberId: string;
  membershipId: string;
  fromTierId: string;
  toTierId: string;
  reason: TierChangeRecordReason;
  /** The sentence a person would want a year later. */
  context?: string | null;
  /** Injectable so a test can put the clock where it needs it. */
  changedAt?: Date;
};

/** Record one tier change. Call it inside the transaction that moves the tier. */
export async function recordTierChange(tx: TierHistoryTx, actor: Actor, input: TierChangeInput): Promise<void> {
  if (input.fromTierId === input.toTierId) {
    // The CHECK constraint would refuse this anyway; failing here says why.
    throw new Error("recordTierChange: from and to are the same tier — that is not a move.");
  }
  const { actorId, actorLabel } = await resolveActor(actor, tx);
  await tx.insert(membershipTierChanges).values({
    memberId: input.memberId,
    membershipId: input.membershipId,
    fromTierId: input.fromTierId,
    toTierId: input.toTierId,
    actorId,
    actorLabel,
    reason: input.reason,
    context: input.context ?? null,
    ...(input.changedAt ? { changedAt: input.changedAt } : {}),
  });
}
