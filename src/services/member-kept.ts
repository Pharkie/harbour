import { eq, type SQL } from "drizzle-orm";

import { db } from "../db/client.js";
import { members } from "../db/schema/index.js";

/**
 * The live record a lookup lands on: itself, or, when it was merged away, the
 * record it was merged into (`merged_into_id`, followed down a chain), so a
 * Stripe event on a merged record's customer or subscription reaches the person.
 */
export async function liveMemberOrMergedInto(where: SQL, followMerge: boolean): Promise<string | null> {
  const rows = await db.select({ id: members.id, deletedAt: members.deletedAt, mergedIntoId: members.mergedIntoId }).from(members).where(where);
  const live = rows.find((r) => !r.deletedAt);
  if (live) return live.id;
  if (!followMerge) return null;
  let next = rows.find((r) => r.mergedIntoId)?.mergedIntoId ?? null;
  for (let hops = 0; next && hops < 10; hops++) {
    const [m] = await db.select({ id: members.id, deletedAt: members.deletedAt, mergedIntoId: members.mergedIntoId }).from(members).where(eq(members.id, next)).limit(1);
    if (!m) return null;
    if (!m.deletedAt) return m.id;
    next = m.mergedIntoId;
  }
  return null;
}

/** The record an email link's id means now: the one it was merged into, else
 *  itself (a deleted or erased record included). */
export const keptRecordId = async (id: string): Promise<string> => (await liveMemberOrMergedInto(eq(members.id, id), true)) ?? id;
