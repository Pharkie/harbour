import { and, eq, inArray, isNull, ne } from "drizzle-orm";

import { db } from "../db/client.js";
import { memberRoles, members } from "../db/schema/index.js";
import { holdsRole, isStaffRole } from "../lib/capabilities.js";
import { UUID_RE } from "../lib/ids.js";
import { assertNotViaKey, ServiceError, type Actor } from "./authz.js";
import { heldRoles, rolesFrom } from "./staff-roles.js";

// 🛑 A RECORD THAT HOLDS A STAFF ROLE IS A WAY INTO HARBOUR, so whatever could
// hand its powers to somebody else, or take it away, is superadmin-only
// (docs/roles.md, "Privilege-escalation guards"): role grant, password set, role
// at creation, and the four here:
//
// - its EMAIL: a reset link goes to whatever address the record holds, so a
//   People-write role that changes it and asks for a reset signs in as them;
// - ARCHIVE: sign-in ends with the filing state (member-archive.ts, canSignIn),
//   and the staff roles go, so neither Reinstate nor a rejoin brings access back;
// - ERASE and MERGE: the record, and its sign-in, go.
//
// Each is People-write for an ordinary member's record.

export type StaffLoginChange = "email" | "archive" | "erase" | "merge";

const REFUSED: Record<StaffLoginChange, string> = {
  email: "Only a superadmin can change the email of someone with staff access.",
  archive: "Only a superadmin can archive someone with staff access.",
  erase: "Only a superadmin can erase someone with staff access.",
  merge: "Only a superadmin can merge someone with staff access.",
};

const LAST: Record<Exclude<StaffLoginChange, "email">, string> = {
  archive: "Can’t archive the last superadmin.",
  erase: "Can’t erase the last superadmin.",
  merge: "Can’t merge away the last superadmin.",
};

/** Refuses anyone but a superadmin when `targetRole` is a staff role. */
export function assertMayChangeStaffLogin(actor: Actor, targetRole: string | null | undefined, change: StaffLoginChange): void {
  if (isStaffRole(targetRole)) assertNotViaKey(actor);
  if (isStaffRole(targetRole) && !holdsRole(actor, "superadmin")) throw new ServiceError("forbidden", REFUSED[change]);
}

/**
 * Refuses when no superadmin but `memberId` could still sign in afterwards:
 * the one guard against Harbour losing its last full-access login. An archived
 * superadmin cannot sign in (`canSignIn`), so does not count.
 */
export async function assertNotLastSuperadmin(memberId: string, message: string): Promise<void> {
  const [other] = await db
    .select({ id: members.id })
    .from(members)
    .where(
      and(
        inArray(members.id, db.select({ id: memberRoles.memberId }).from(memberRoles).where(eq(memberRoles.role, "superadmin"))),
        ne(members.id, memberId),
        isNull(members.deletedAt),
        ne(members.filingState, "archived"),
      ),
    )
    .limit(1);
  if (!other) throw new ServiceError("invalid", message);
}

/**
 * The guard for what ends a record's sign-in: archive, erase, or being merged
 * away. A staff record needs a superadmin, and the last superadmin stays.
 * A missing record passes, for the caller to answer "not found".
 */
export async function assertMayEndStaffLogin(actor: Actor, memberId: string, change: Exclude<StaffLoginChange, "email">): Promise<void> {
  if (!UUID_RE.test(memberId)) return;
  const [target] = await db.select({ held: heldRoles }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!target) return;
  const { role, roles } = rolesFrom(target.held);
  assertMayChangeStaffLogin(actor, role, change);
  if (roles.includes("superadmin")) await assertNotLastSuperadmin(memberId, LAST[change]);
}
