import { and, count, desc, eq, inArray, type SQL } from "drizzle-orm";

import { db } from "../db/client.js";
import { auditLog, emailCampaigns, events, journalArticles, journalAuthors, journalIssues, members, siteFiles, siteFolders, sitePages } from "../db/schema/index.js";
import { AUDIT_ID_FIELDS, readableDetail, type AuditIdFamily, type AuditNames } from "../lib/audit-detail.js";
import { issueName } from "../lib/issue-name.js";
import {
  actionsForKinds,
  AUDIT_ACTION_KIND,
  AUDIT_KIND_LABELS,
  auditLabel,
  AUDIT_PAGE_SIZE,
  type AuditAction,
  type AuditKind,
} from "../lib/audit-actions.js";
import { byCountDesc } from "../lib/facets.js";
import { agentRequest } from "./agent-request.js";
import { assertCan, assertSection, ServiceError, type Actor } from "./authz.js";
import { holdsRole } from "../lib/capabilities.js";
import { nameOf } from "../lib/member-name.js";

// Staff-action audit trail. WRITES and EXPORTS, not reads (migration 0104 explains
// why). It answers "who changed this member's record, and when", the question a
// member complaint or an ICO enquiry asks.
//
// The vocabulary lives in client-safe `lib/audit-actions.ts` because the admin
// island needs it too; it is re-exported here for server-side callers.
export {
  actionsForKinds,
  AUDIT_ACTION_KIND,
  AUDIT_ACTIONS,
  AUDIT_KIND_LABELS,
  AUDIT_KINDS,
  AUDIT_LABELS,
  AUDIT_PAGE_SIZE,
  type AuditAction,
  type AuditKind,
} from "../lib/audit-actions.js";

/**
 * How a staff action is attributed, once, so every trail spells a person the
 * same way.
 *
 * 🛑 Returns the id to STORE as well as the label: `actorId` is null unless the
 * member row still exists. `actor_id` is a foreign key to `members`, so storing
 * an id that does not resolve makes the insert fail, and a caller that swallows
 * the error records nothing. The label survives erasure either way.
 *
 * Exported because `membership_tier_changes` denormalises an actor the same
 * way; a second copy of this rule is how two trails start naming one admin
 * differently. Takes a `tx` so a caller can attribute inside its transaction.
 */
export async function resolveActor(actor: Actor, tx: DbOrTx = db): Promise<{ actorId: string | null; actorLabel: string }> {
  if (actor?.id) {
    const [who] = await tx
      .select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email })
      .from(members)
      .where(eq(members.id, actor.id))
      .limit(1);
    if (!who) return { actorId: null, actorLabel: `(deleted account ${actor.id.slice(0, 8)})` };
    return { actorId: actor.id, actorLabel: nameOf(who) || who.email };
  }
  // A system actor (a cron job acting as staff) still needs attributing.
  if (actor?.role) return { actorId: null, actorLabel: `System (${actor.role})` };
  return { actorId: null, actorLabel: "Unknown" };
}

type DbOrTx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

/** A keyed write's detail: the key's name and, when the agent sent one, the
 *  person's ask in their own words (services/agent-request.ts) as
 *  `keyRequest`: the key's words, never `request`, which is Harbour's own. */
function keyDetail(detail: Record<string, unknown> | undefined, key: string): Record<string, unknown> {
  const request = agentRequest.getStore();
  return { ...detail, viaKey: key, ...(request ? { keyRequest: request } : {}) };
}

/** Superadmins are emailed about staff-level changes (services/staff-change-notice.ts).
 *  Loaded when needed, so the audit write stays free of the people reads it makes. */
export async function announceAudit(auditId: string | undefined, action: string, extra?: { alsoTo?: string[] }): Promise<void> {
  try {
    const { noticeAuditEntry } = await import("./staff-change-notice.js");
    noticeAuditEntry(auditId, action, extra);
  } catch (e) {
    console.error("[audit] notice failed", e);
  }
}

/**
 * Record something a staff member did.
 *
 * NEVER throws: a tier change that fails because logging failed is worse for
 * the member than a missing log line. Failures go to the console, where the
 * container log picks them up.
 *
 * `actorLabel` is denormalised on purpose (see the schema): the entry has to
 * stay readable after the actor is erased.
 *
 * 🛑 `subjectId` is a FOREIGN KEY TO MEMBERS. Anything else (a page, an issue,
 * a build) belongs in `subjectLabel` plus `detail`, or the insert violates the
 * constraint, this function swallows it, and the action records nothing.
 */
export async function recordAudit(input: {
  actor: Actor;
  action: AuditAction;
  subjectId?: string | null;
  subjectLabel?: string | null;
  detail?: Record<string, unknown>;
  /** Not stored: addresses the staff-change notice also goes to (an old sign-in address). */
  noticeAlsoTo?: string[];
}): Promise<void> {
  try {
    const { actorId, actorLabel } = await resolveActor(input.actor);
    // 🛑 A write made with an API key says so: "Jane Smith via key Claude".
    // The actor carries the key; the request context is the fallback for a
    // service that built its own actor.
    const { requestKey } = await import("./api-keys.js");
    const viaKey = input.actor?.viaKey ?? requestKey.getStore();

    const [row] = await db
      .insert(auditLog)
      .values({
        actorId,
        actorLabel: viaKey ? `${actorLabel} via key ${viaKey.name}` : actorLabel,
        action: input.action,
        subjectId: input.subjectId ?? null,
        subjectLabel: input.subjectLabel ?? null,
        detail: viaKey ? keyDetail(input.detail, viaKey.name) : (input.detail ?? null),
      })
      .returning({ id: auditLog.id });
    void announceAudit(row?.id, input.action, { alsoTo: input.noticeAlsoTo });
  } catch (e) {
    console.error("[audit] failed to record", input.action, e);
  }
}

/**
 * `recordAudit` inside the caller's transaction, and it DOES throw: the entry
 * lands with the change or neither does (a failed insert would abort the
 * transaction anyway).
 *
 * 🛑 IT RETURNS THE ROW'S ID AND ANNOUNCES NOTHING: for a verb the superadmins
 * are emailed about (`STAFF_CHANGE_ACTIONS`), the caller calls
 * `announceAudit(id, action)` after its transaction resolves, so a change
 * that rolled back is never announced and a slow commit never loses the email.
 */
export async function recordAuditIn(
  tx: DbOrTx,
  input: { actor: Actor; action: AuditAction; subjectId?: string | null; subjectLabel?: string | null; detail?: Record<string, unknown> },
): Promise<string | undefined> {
  const { actorId, actorLabel } = await resolveActor(input.actor, tx);
  const { requestKey } = await import("./api-keys.js");
  const viaKey = input.actor?.viaKey ?? requestKey.getStore();
  const [row] = await tx
    .insert(auditLog)
    .values({
      actorId,
      actorLabel: viaKey ? `${actorLabel} via key ${viaKey.name}` : actorLabel,
      action: input.action,
      subjectId: input.subjectId ?? null,
      subjectLabel: input.subjectLabel ?? null,
      detail: viaKey ? keyDetail(input.detail, viaKey.name) : (input.detail ?? null),
    })
    .returning({ id: auditLog.id });
  return row?.id;
}

export type AuditEntry = {
  id: string;
  actorLabel: string;
  action: AuditAction;
  actionLabel: string;
  subjectId: string | null;
  subjectLabel: string | null;
  detail: Record<string, unknown> | null;
  /** Names for the ids in `detail`, by id (lib/audit-detail.ts). */
  names: AuditNames;
  createdAt: string;
};

const toEntry = (r: typeof auditLog.$inferSelect, names: AuditNames = {}): AuditEntry => ({
  id: r.id,
  actorLabel: r.actorLabel,
  action: r.action as AuditAction,
  actionLabel: auditLabel(r.action, r.detail as Record<string, unknown> | null),
  subjectId: r.subjectId,
  subjectLabel: r.subjectLabel,
  detail: readableDetail(r.detail),
  names,
  createdAt: r.createdAt.toISOString(),
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The ids a detail value holds: one, or a list of them. */
const idsIn = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter((one): one is string => typeof one === "string" && UUID.test(one));

/** Each family's names for a set of ids: one query a family. */
const NAME_LOOKUPS: Record<AuditIdFamily, (ids: string[]) => Promise<{ id: string; name: string }[]>> = {
  campaign: (ids) => db.select({ id: emailCampaigns.id, name: emailCampaigns.subject }).from(emailCampaigns).where(inArray(emailCampaigns.id, ids)),
  file: (ids) => db.select({ id: siteFiles.id, name: siteFiles.title }).from(siteFiles).where(inArray(siteFiles.id, ids)),
  folder: (ids) => db.select({ id: siteFolders.id, name: siteFolders.name }).from(siteFolders).where(inArray(siteFolders.id, ids)),
  event: (ids) => db.select({ id: events.id, name: events.title }).from(events).where(inArray(events.id, ids)),
  page: async (ids) =>
    (await db.select({ id: sitePages.id, slug: sitePages.slug }).from(sitePages).where(inArray(sitePages.id, ids))).map((r) => ({ id: r.id, name: `/${r.slug}` })),
  issue: async (ids) =>
    (await db.select({ id: journalIssues.id, volume: journalIssues.volume, number: journalIssues.number }).from(journalIssues).where(inArray(journalIssues.id, ids))).map(
      (r) => ({ id: r.id, name: issueName(r) }),
    ),
  article: (ids) => db.select({ id: journalArticles.id, name: journalArticles.title }).from(journalArticles).where(inArray(journalArticles.id, ids)),
  author: (ids) => db.select({ id: journalAuthors.id, name: journalAuthors.name }).from(journalAuthors).where(inArray(journalAuthors.id, ids)),
  member: async (ids) =>
    (await db.select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(inArray(members.id, ids))).map(
      (r) => ({ id: r.id, name: nameOf(r) }),
    ),
};

/**
 * The names of every id a page of entries' details carry, looked up together:
 * one query per kind of record the page names, never one per row. An id whose
 * record is gone has no name here, and the line says so.
 */
async function detailNames(rows: (typeof auditLog.$inferSelect)[]): Promise<Map<string, string>> {
  const wanted = new Map<AuditIdFamily, Set<string>>();
  for (const r of rows) {
    for (const [k, v] of Object.entries(r.detail ?? {})) {
      const family = AUDIT_ID_FIELDS[k]?.family;
      if (!family) continue;
      if (!wanted.has(family)) wanted.set(family, new Set());
      for (const id of idsIn(v)) wanted.get(family)!.add(id);
    }
  }
  const found = await Promise.all([...wanted].map(([family, ids]) => NAME_LOOKUPS[family]([...ids])));
  return new Map(found.flat().filter((r) => r.name).map((r) => [r.id, r.name]));
}

/** The names one entry's details need, from the page's lookup. */
function namesFor(r: typeof auditLog.$inferSelect, all: Map<string, string>): AuditNames {
  const out: AuditNames = {};
  for (const v of Object.values(r.detail ?? {})) for (const id of idsIn(v)) if (all.has(id)) out[id] = all.get(id)!;
  return out;
}

/** One option in the Activity rail. */
export type AuditFacetOption = { id: string; label: string; count: number };

export type AuditQuery = {
  /** Kinds to keep. Empty means every kind — a rail with nothing ticked filters
   *  nothing, as every other list here behaves. */
  kinds?: readonly AuditKind[];
  /** Actor labels to keep. The trail stores the label, not a join (see the
   *  schema): the entry has to stay readable after the actor is erased, so the
   *  label is what the rail can offer and what it filters on. */
  actors?: readonly string[];
  /** Zero-based. Clamped to the last page that exists, so a stale link lands on
   *  real rows rather than an empty screen. */
  page?: number;
};

export type AuditPage = {
  entries: AuditEntry[];
  /** Entries matching the current filters — NOT the size of the table. */
  total: number;
  page: number;
  pageSize: number;
  /** Rail options, count-ordered. Each dimension's counts reflect the OTHER
   *  dimension's filter, the house rule for a facet rail (docs/facets.md §1). */
  kinds: AuditFacetOption[];
  actors: AuditFacetOption[];
};

/**
 * 🛑 THE ACTIVITY LOG IS A SUPERADMIN'S. Signed in, Settings at Edit, which
 * only a superadmin holds. With an API key (the activity_log agent tool), only
 * a superadmin's key, and only with Name and email and Record history and
 * data requests at View: the log names staff and members and carries each
 * record's changes, as `person_history` does.
 */
export function assertActivityLogAccess(actor: Actor): void {
  if (!actor?.viaKey) return assertSection(actor, "settings", "write");
  if (!holdsRole(actor, "superadmin")) throw new ServiceError("forbidden", "Only a superadmin's key can read the Activity log.");
  assertCan(actor, "person.basic", "read");
  assertCan(actor, "person.records", "read");
}

/** The people a page of entries names: each entry's subject (always a
 *  person, `audit_log.subject_id`) and the person ids in its details. What a
 *  key's read of the page counts toward its hourly cap on people. */
export function auditPagePeople(entries: readonly AuditEntry[]): string[] {
  const ids = new Set<string>();
  for (const e of entries) {
    if (e.subjectId) ids.add(e.subjectId);
    for (const [k, v] of Object.entries(e.detail ?? {})) if (AUDIT_ID_FIELDS[k]?.family === "member") for (const id of idsIn(v)) ids.add(id);
  }
  return [...ids];
}

/**
 * A page of everything recorded: the Reports → Activity view. Superadmin only:
 * it spans every member, so it's strictly more than any single record shows.
 *
 * 🛑 It pages at the database and never loads the table: the trail grows by
 * hundreds of entries a day, and a capped list would hide last month, the only
 * thing anyone asks it about. Four indexed queries: count, page, and one
 * aggregate per facet dimension.
 */
export async function auditPage(actor: Actor, q: AuditQuery = {}): Promise<AuditPage> {
  assertActivityLogAccess(actor);

  const kinds = q.kinds ?? [];
  const actors = q.actors ?? [];
  // `actionsForKinds` of a non-empty selection is never empty — every kind owns
  // at least one verb — so there is no "IN ()" case to guard.
  const byKind: SQL | undefined = kinds.length ? inArray(auditLog.action, actionsForKinds(kinds)) : undefined;
  const byActor: SQL | undefined = actors.length ? inArray(auditLog.actorLabel, actors) : undefined;
  const where = and(byKind, byActor);

  const [[totalRow], actionRows, actorRows] = await Promise.all([
    db.select({ n: count() }).from(auditLog).where(where),
    // Contextual counts: the Kind column is counted under the ACTOR filter only,
    // and vice versa, so an option's count says what ticking it would yield.
    db.select({ action: auditLog.action, n: count() }).from(auditLog).where(byActor).groupBy(auditLog.action),
    db.select({ actorLabel: auditLog.actorLabel, n: count() }).from(auditLog).where(byKind).groupBy(auditLog.actorLabel),
  ]);

  const total = totalRow?.n ?? 0;
  const pageSize = AUDIT_PAGE_SIZE;
  const lastPage = Math.max(0, Math.ceil(total / pageSize) - 1);
  // Guarded here as well as at the route: a NaN reaching OFFSET is a 500, and
  // the service is called directly by tests and by anything server-side next.
  const asked = Number.isFinite(q.page) ? Math.trunc(q.page as number) : 0;
  const page = Math.min(Math.max(0, asked), lastPage);

  const rows = await db
    .select()
    .from(auditLog)
    .where(where)
    // 🛑 `id` is the tiebreak, and it is load-bearing rather than tidy: entries
    // written in one transaction (a bulk archive) share a timestamp to the
    // microsecond, and an ORDER BY that cannot separate them may return a row on
    // two pages and another on none.
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
    .limit(pageSize)
    .offset(page * pageSize);

  // Fold the per-action counts up into kinds. An action with no kind is one this
  // build does not know: the rail can't offer it, but the rows still render
  // under their raw verb, which is the same trade `toEntry` makes for the label.
  const kindCounts = new Map<AuditKind, number>();
  for (const r of actionRows) {
    const kind = AUDIT_ACTION_KIND[r.action as AuditAction] as AuditKind | undefined;
    if (kind) kindCounts.set(kind, (kindCounts.get(kind) ?? 0) + r.n);
  }

  const names = await detailNames(rows);

  return {
    entries: rows.map((r) => toEntry(r, namesFor(r, names))),
    total,
    page,
    pageSize,
    // Count-ordered, A→Z on a tie (docs/facets.md): the rail caps at three
    // visible options, so an option-list order would hide the busy kinds behind
    // "More" on a screen whose whole purpose is what happened lately.
    kinds: [...kindCounts]
      .map(([id, n]) => ({ id, label: AUDIT_KIND_LABELS[id], count: n }))
      .sort(byCountDesc),
    actors: actorRows.map((r) => ({ id: r.actorLabel, label: r.actorLabel, count: r.n })).sort(byCountDesc),
  };
}
