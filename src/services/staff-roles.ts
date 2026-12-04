import { and, asc, eq, inArray, isNull, ne, notInArray, sql } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { memberRoles, members } from "../db/schema/index.js";
import type { StaffHolder } from "../lib/access-matrix.js";
import { resolveRoles, topRole, type StaffRole } from "../lib/capabilities.js";
import { assertSuperadmin, type Actor, type Role } from "./authz.js";
import { nameOf } from "../lib/member-name.js";

// Where a person's staff roles are read and written: one `member_roles` row
// per role (`resolveRoles`, lib/capabilities.ts).

// 🛑 THE SUBQUERY IS ITS OWN `sql`. In a select from one table, drizzle prints
// the columns of a selected `sql` bare (`"member_id" = "id"`), and bare, `id`
// binds to the inner table first. Nested, every column keeps its table's name.
const rolesSubquery = sql`select array_agg(${memberRoles.role}::text) from ${memberRoles} where ${memberRoles.memberId} = ${members.id}`;

/** A person's `member_roles` rows as a column, to select from any query over
 *  `members`. */
export const heldRoles = sql<string[]>`coalesce((${rolesSubquery}), '{}')`;

/** An actor's `role` (their top role, or `member`) and `roles`, from `heldRoles`. */
export function rolesFrom(held: readonly string[] | null | undefined): { role: Role; roles: StaffRole[] } {
  const roles = resolveRoles(held ?? []);
  return { role: topRole(roles) ?? "member", roles };
}

/** The person as an actor holding every role they hold, for work done on
 *  their behalf later (a scheduled send). Null for no such person. */
export async function actorById(memberId: string): Promise<NonNullable<Actor> | null> {
  const [m] = await db.select({ held: heldRoles }).from(members).where(eq(members.id, memberId)).limit(1);
  return m ? { id: memberId, ...rolesFrom(m.held) } : null;
}

/** The roles a person holds; none for no such person. */
export async function rolesOfMember(memberId: string, tx: DbOrTx = db): Promise<StaffRole[]> {
  const [m] = await tx.select({ held: heldRoles }).from(members).where(eq(members.id, memberId)).limit(1);
  return m ? rolesFrom(m.held).roles : [];
}

/**
 * Give a person exactly `roles`; none takes their access away. No gate: the
 * caller's is `assertSuperadmin`.
 */
export async function setStaffRoles(tx: DbOrTx, memberId: string, roles: readonly StaffRole[]): Promise<void> {
  const keep = [...new Set(roles)];
  await tx.delete(memberRoles).where(keep.length ? and(eq(memberRoles.memberId, memberId), notInArray(memberRoles.role, keep)) : eq(memberRoles.memberId, memberId));
  const keys = await import("./api-keys.js");
  if (keep.length) {
    await tx.insert(memberRoles).values(keep.map((role) => ({ memberId, role }))).onConflictDoNothing();
    // A role lost: each key's grants come down to what is left.
    await keys.trimKeysToRoles(tx, memberId, keep);
  }
  // No staff role left: no AI access, and every API key revoked.
  else await keys.withdrawAiAccess(tx, memberId);
  await tx.update(members).set({ updatedAt: new Date() }).where(eq(members.id, memberId));
}

/**
 * A `members` row that holds a staff role now: a `member_roles` row, on a
 * record neither deleted nor archived. Archiving removes a person's roles
 * (member-archive.ts), and an archived record still holding one cannot sign in
 * (`canSignIn`), so it does not count.
 */
const holdsStaffRoleNow = () =>
  and(inArray(members.id, db.select({ id: memberRoles.memberId }).from(memberRoles)), isNull(members.deletedAt), ne(members.filingState, "archived"));

/**
 * The addresses among `addresses` that are the sign-in address of somebody
 * holding a staff role now, lower-cased. What EMAIL_ONLY_TO=staff delivers to
 * (`sendSes`, services/ses.ts; lib/email-only-to.ts).
 */
export async function staffAddressesAmong(addresses: readonly string[]): Promise<Set<string>> {
  const wanted = [...new Set(addresses.map((a) => a.trim().toLowerCase()).filter(Boolean))];
  if (wanted.length === 0) return new Set();
  const rows = await db
    .select({ email: members.email })
    .from(members)
    .where(and(inArray(sql`lower(${members.email})`, wanted), holdsStaffRoleNow()));
  return new Set(rows.map((r) => r.email.toLowerCase()));
}

/** Whether the person holds a staff role now, by the same rule. */
export async function isStaffMember(memberId: string): Promise<boolean> {
  const [r] = await db.select({ id: members.id }).from(members).where(and(eq(members.id, memberId), holdsStaffRoleNow())).limit(1);
  return Boolean(r);
}

/**
 * Everyone who holds a staff role now (`holdsStaffRoleNow`), by name: who
 * holds each role, on the superadmin's Staff access page.
 */
export async function staffHolders(actor: Actor): Promise<StaffHolder[]> {
  assertSuperadmin(actor);
  const rows = await db
    .select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, held: heldRoles })
    .from(members)
    .where(holdsStaffRoleNow())
    .orderBy(asc(members.firstName), asc(members.lastName));
  return rows
    .map((r) => ({ id: r.id, name: nameOf(r), roles: rolesFrom(r.held).roles }))
    .filter((r) => r.roles.length > 0);
}

/** Everyone holding one staff role now, with an address: who an automatic
 *  email for that role reaches (an event's feedback report, when the event has
 *  no organiser, goes to the Events admins). */
export async function roleHolderRecipients(role: StaffRole): Promise<{ id: string; email: string; firstName: string }[]> {
  const rows = await db
    .select({ id: members.id, email: members.email, firstName: members.firstName })
    .from(members)
    .where(and(inArray(members.id, db.select({ id: memberRoles.memberId }).from(memberRoles).where(eq(memberRoles.role, role))), holdsStaffRoleNow()))
    .orderBy(asc(members.firstName), asc(members.lastName));
  return rows.map((r) => ({ id: r.id, email: r.email, firstName: r.firstName ?? "" }));
}

/** A superadmin, for an ops script that acts with their authority; undefined
 *  when nobody holds the role. */
export async function findSuperadmin(): Promise<{ id: string } | undefined> {
  const [r] = await db.select({ id: memberRoles.memberId }).from(memberRoles).where(eq(memberRoles.role, "superadmin")).limit(1);
  return r;
}
