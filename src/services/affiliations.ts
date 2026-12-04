import { and, asc, countDistinct, eq, inArray, sql } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { institutions, memberAffiliations } from "../db/schema/index.js";
import { recordAudit } from "./audit.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";

// Institutions (a managed list, People → Institutions) and the member ↔
// institution links: "trained at" (history) and "current" (affiliation). Reads
// are open to signed-in contexts (the profile editor + public profile); managing
// the list is People at Edit (people write), signed in or by key.

export type Institution = { id: string; name: string; active: boolean; approved: boolean; position: number; inUse: number };
export type InstitutionRef = { id: string; name: string };
export type MemberAffiliations = { trained: InstitutionRef[]; current: InstitutionRef[] };

const instCols = { id: institutions.id, name: institutions.name, active: institutions.active, approved: institutions.approved, position: institutions.position };

/** The institution list — active only by default (for the pickers), all for the
 *  manager. `inUse` is the number of distinct members linked (a member linked both
 *  trained + current counts once), which the manager uses to block/label deletion. */
export async function listInstitutions(opts: { includeInactive?: boolean } = {}): Promise<Institution[]> {
  const rows = await db
    .select({ ...instCols, inUse: countDistinct(memberAffiliations.memberId) })
    .from(institutions)
    .leftJoin(memberAffiliations, eq(memberAffiliations.institutionId, institutions.id))
    .groupBy(institutions.id)
    .orderBy(asc(institutions.position), asc(institutions.name));
  const mapped = rows.map((r) => ({ ...r, inUse: Number(r.inUse) }));
  // Default (the pickers) shows curated entries only — active AND approved. The
  // manager (?all) sees everything, incl. inactive + pending member suggestions.
  return opts.includeInactive ? mapped : mapped.filter((r) => r.active && r.approved);
}

/**
 * The picker list for a specific member's self-service profile: the curated
 * (approved + active) institutions PLUS any the member is already linked to — so a
 * member's own pending "Other" suggestion shows as a ticked option, never vanishes.
 */
export async function listInstitutionsForMember(memberId: string): Promise<InstitutionRef[]> {
  const curated = await db
    .select({ id: institutions.id, name: institutions.name, position: institutions.position })
    .from(institutions)
    .where(and(eq(institutions.active, true), eq(institutions.approved, true)));
  const mine = await db
    .selectDistinct({ id: institutions.id, name: institutions.name, position: institutions.position })
    .from(memberAffiliations)
    .innerJoin(institutions, eq(institutions.id, memberAffiliations.institutionId))
    .where(eq(memberAffiliations.memberId, memberId));
  const byId = new Map<string, { id: string; name: string; position: number }>();
  for (const r of [...curated, ...mine]) byId.set(r.id, r);
  return [...byId.values()]
    .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name))
    .map(({ id, name }) => ({ id, name }));
}

/**
 * Find an institution by name (case-insensitive) or create it as an UNAPPROVED
 * member suggestion (for the profile's "Other" box). No settings authz — the
 * member is editing their own profile. Returns the id, or null for a blank name.
 */
export async function findOrCreateMemberInstitution(name: string): Promise<string | null> {
  const clean = name.trim();
  if (!clean) return null;
  const [existing] = await db
    .select({ id: institutions.id })
    .from(institutions)
    .where(sql`lower(${institutions.name}) = lower(${clean})`)
    .limit(1);
  if (existing) return existing.id;
  const all = await db.select({ id: institutions.id }).from(institutions);
  const [row] = await db.insert(institutions).values({ name: clean, position: all.length, approved: false }).returning({ id: institutions.id });
  return row!.id;
}

export async function createInstitution(actor: Actor, name: string): Promise<{ id: string }> {
  assertSection(actor, "people", "write");
  const clean = name.trim();
  if (!clean) throw new ServiceError("invalid", "An institution name is required.");
  const [clash] = await db.select({ id: institutions.id }).from(institutions).where(eq(institutions.name, clean)).limit(1);
  if (clash) throw new ServiceError("invalid", `“${clean}” is already on the list.`);
  const all = await db.select({ id: institutions.id }).from(institutions);
  const [row] = await db.insert(institutions).values({ name: clean, position: all.length }).returning({ id: institutions.id });
  await recordAudit({ actor, action: "institution.added", subjectLabel: clean, detail: { institutionId: row!.id } });
  return { id: row!.id };
}

export async function updateInstitution(actor: Actor, id: string, input: { name?: string; active?: boolean; position?: number; approved?: boolean }): Promise<boolean> {
  assertSection(actor, "people", "write");
  const set: Record<string, unknown> = {};
  if (input.name != null) {
    const n = input.name.trim();
    if (!n) throw new ServiceError("invalid", "An institution name is required.");
    set.name = n;
  }
  if (input.active != null) set.active = input.active;
  if (input.position != null) set.position = input.position;
  if (input.approved != null) set.approved = input.approved;
  if (Object.keys(set).length === 0) return true;
  const [before] = await db.select({ name: institutions.name }).from(institutions).where(eq(institutions.id, id)).limit(1);
  const r = await db.update(institutions).set(set).where(eq(institutions.id, id)).returning({ id: institutions.id });
  if (r[0]) await recordAudit({ actor, action: "institution.changed", subjectLabel: before?.name ?? null, detail: { institutionId: id, ...set } });
  return r.length > 0;
}

/**
 * Put the institutions in this order.
 *
 * The manager sends the whole list as it should read, not a swap with a
 * neighbour: two position PATCHes can leave a pair of rows sharing a number if
 * the second fails, and a dragged row is not two positions exchanged. Same
 * shape as `reorderTiers` and `reorderNavLevel`.
 *
 * 🛑 Every institution, including the inactive and unapproved ones. The manager
 * loads `?all=1` and the position column is one sequence over the whole table,
 * so a list of only the active ones would renumber the rest on top of them.
 */
export async function reorderInstitutions(actor: Actor, ids: string[]): Promise<Institution[]> {
  assertSection(actor, "people", "write");
  const all = await db.select({ id: institutions.id }).from(institutions);
  const wanted = new Set(ids);
  if (ids.length !== wanted.size) throw new ServiceError("invalid", "That order names an institution twice.");
  if (wanted.size !== all.length || all.some((i) => !wanted.has(i.id))) {
    throw new ServiceError("invalid", "That order is missing an institution. Send every institution, in the order they should read.");
  }
  await db.transaction(async (tx) => {
    for (const [i, id] of ids.entries()) {
      await tx.update(institutions).set({ position: i + 1 }).where(eq(institutions.id, id));
    }
  });
  return listInstitutions({ includeInactive: true });
}

/** Delete an institution — refused while any member is still linked to it. The
 *  pre-check gives a friendly error; the FK is ON DELETE restrict, so the DB is
 *  the real backstop (and catches the TOCTOU race where a link is added between
 *  the check and the delete). */
export async function deleteInstitution(actor: Actor, id: string): Promise<boolean> {
  assertSection(actor, "people", "write");
  const [inUse] = await db.select({ id: memberAffiliations.id }).from(memberAffiliations).where(eq(memberAffiliations.institutionId, id)).limit(1);
  if (inUse) throw new ServiceError("invalid", "This institution is linked to members — deactivate it instead of deleting.");
  try {
    const r = await db.delete(institutions).where(eq(institutions.id, id)).returning({ id: institutions.id, name: institutions.name });
    if (r[0]) await recordAudit({ actor, action: "institution.deleted", subjectLabel: r[0].name, detail: { institutionId: id } });
    return r.length > 0;
  } catch (err) {
    // 23503 = foreign_key_violation: a member was linked between the check and here.
    if (err && typeof err === "object" && (err as { code?: string }).code === "23503")
      throw new ServiceError("invalid", "This institution is linked to members — deactivate it instead of deleting.");
    throw err;
  }
}

// ── Member affiliations ──────────────────────────────────────────────────────

/** A member's affiliations, grouped by kind (with names, for editor + display). */
export async function getMemberAffiliations(memberId: string): Promise<MemberAffiliations> {
  const rows = await db
    .select({ kind: memberAffiliations.kind, id: institutions.id, name: institutions.name, position: institutions.position })
    .from(memberAffiliations)
    .innerJoin(institutions, eq(institutions.id, memberAffiliations.institutionId))
    .where(eq(memberAffiliations.memberId, memberId))
    .orderBy(asc(institutions.position), asc(institutions.name));
  const out: MemberAffiliations = { trained: [], current: [] };
  for (const r of rows) (r.kind === "current" ? out.current : out.trained).push({ id: r.id, name: r.name });
  return out;
}

/**
 * Replace a member's affiliations for both kinds. No authz of its own — callers
 * (member self-service after the actor==self check, admin after assertSection)
 * are already authorised. Validates the ids against the institution table and
 * de-dupes; silently drops unknown ids.
 */
export async function replaceMemberAffiliations(memberId: string, trained: string[], current: string[], on: DbOrTx = db): Promise<void> {
  const wanted = [...new Set([...trained, ...current])];
  const valid = wanted.length
    ? new Set((await on.select({ id: institutions.id }).from(institutions).where(inArray(institutions.id, wanted))).map((r) => r.id))
    : new Set<string>();
  const rows = [
    ...new Set(trained.filter((id) => valid.has(id))),
  ].map((institutionId) => ({ memberId, institutionId, kind: "trained" }))
    .concat(
      [...new Set(current.filter((id) => valid.has(id)))].map((institutionId) => ({ memberId, institutionId, kind: "current" })),
    );
  await on.transaction(async (tx) => {
    await tx.delete(memberAffiliations).where(eq(memberAffiliations.memberId, memberId));
    if (rows.length) await tx.insert(memberAffiliations).values(rows);
  });
}
