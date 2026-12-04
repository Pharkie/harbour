import { and, desc, eq, isNull, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { auditLog, members } from "../db/schema/index.js";
import { UUID_RE } from "../lib/ids.js";

// WHETHER A PERSON'S FIND A THERAPIST LISTING MAY SHOW: the words an agent
// writes there go public (services/agent-member-changes.ts).

/**
 * Whether this person's Find a therapist listing may show, now or later
 * without them choosing it again: they are opted in (listed today, or once
 * their membership is live), or their listing was last switched off by anyone
 * but themselves (staff, a key, an archive). 🛑 NOT "LISTED NOW": a key pauses
 * a listing as an ordinary write, and a lapsed member comes back, so words
 * changed meanwhile would go public unseen. A member who took themselves off
 * chooses again, at /account, to come back.
 */
export async function listingMayShow(id: string): Promise<boolean> {
  if (!UUID_RE.test(id)) return false;
  const [m] = await db.select({ optedIn: members.directoryOptIn }).from(members).where(and(eq(members.id, id), isNull(members.deletedAt))).limit(1);
  if (!m) return false;
  if (m.optedIn) return true;
  const [last] = await db
    .select({ actorId: auditLog.actorId, detail: auditLog.detail })
    .from(auditLog)
    .where(
      and(
        eq(auditLog.subjectId, id),
        or(eq(auditLog.action, "member.archived"), and(eq(auditLog.action, "member.profile_updated"), sql`${auditLog.detail} -> 'fields' @> '["directoryOptIn"]'::jsonb`)),
      ),
    )
    .orderBy(desc(auditLog.createdAt))
    .limit(1);
  return Boolean(last) && (last!.actorId !== id || last!.detail?.viaKey != null);
}

