import { and, desc, eq, gte, isNull } from "drizzle-orm";

import { db } from "../db/client.js";
import { auditLog, members } from "../db/schema/index.js";
import { AUDIT_LABELS, type AuditAction } from "../lib/audit-actions.js";
import { can, opensRecord } from "../lib/capabilities.js";
import { UUID_RE } from "../lib/ids.js";
import { ServiceError, type Actor } from "./authz.js";
import { HISTORY_ACCESS } from "./members.js";

// ONE PERSON'S RECORD CHANGES: when, what kind of change, which fields, and who
// made it. The Record changes rows of the record's History tab
// (`getMemberHistory`, services/members.ts), read from the same audit rows on
// the same grant, with the field names those rows carry and the tab does not
// show. For a question such as "has this member's address changed this year".
//
// 🛑 FIELD NAMES, NEVER VALUES. The audit log holds no old values (a staff edit
// and a member's own edit both record which fields changed, and nothing else),
// so this answers "did it change, when, and who changed it", never "what was it".

/** Who made a change: the person themself, a member of staff, an API key, or a scheduled job. */
export type RecordChangeBy = "self" | "staff" | "key" | "system";

export type RecordChange = {
  when: string;
  action: AuditAction;
  /** The Activity log's words for the action. */
  what: string;
  /** The fields the change named, where it names any. */
  fields: string[];
  by: RecordChangeBy;
  /** As the audit row recorded it: a name, "<name> via key <key>", or "System (<role>)". */
  byLabel: string;
};

/**
 * One person's record changes, newest first. `since` keeps the ones on or after
 * it; `limit` caps the list (200, as the History tab caps it). The History tab's
 * grant: a role that opens the record and reads its Record changes
 * (`HISTORY_ACCESS.changes`).
 */
export async function recordChangeHistory(actor: Actor, memberId: string, opts: { since?: Date; limit?: number } = {}): Promise<RecordChange[]> {
  if (!actor || !opensRecord(actor) || !can(actor, HISTORY_ACCESS.changes, "read")) throw new ServiceError("forbidden", "You don't have access to this area");
  if (!UUID_RE.test(memberId)) throw new ServiceError("not_found", "Member not found.");
  const [m] = await db
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.id, memberId), isNull(members.deletedAt)))
    .limit(1);
  if (!m) throw new ServiceError("not_found", "Member not found.");

  const rows = await db
    .select({ action: auditLog.action, actorId: auditLog.actorId, actorLabel: auditLog.actorLabel, detail: auditLog.detail, createdAt: auditLog.createdAt })
    .from(auditLog)
    .where(and(eq(auditLog.subjectId, memberId), opts.since ? gte(auditLog.createdAt, opts.since) : undefined))
    .orderBy(desc(auditLog.createdAt))
    .limit(Math.min(Math.max(opts.limit ?? 200, 1), 200));

  return rows.map((r) => ({
    when: r.createdAt.toISOString(),
    action: r.action as AuditAction,
    what: AUDIT_LABELS[r.action as AuditAction] ?? r.action,
    fields: fieldsOf(r.detail),
    by: byOf(r, memberId),
    byLabel: r.actorLabel,
  }));
}

function fieldsOf(detail: Record<string, unknown> | null): string[] {
  const f = detail?.fields;
  return Array.isArray(f) ? f.filter((x): x is string => typeof x === "string") : [];
}

/** A key's write says so in its detail (services/audit.ts); otherwise the actor decides. */
function byOf(r: { actorId: string | null; actorLabel: string; detail: Record<string, unknown> | null }, memberId: string): RecordChangeBy {
  if (r.detail?.viaKey) return "key";
  if (r.actorId === memberId) return "self";
  if (r.actorId) return "staff";
  // An erased member of staff leaves no id but a label; a job is "System (<role>)".
  return r.actorLabel.startsWith("System (") ? "system" : "staff";
}
