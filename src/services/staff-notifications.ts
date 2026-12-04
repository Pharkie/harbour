import { and, eq, inArray, isNull } from "drizzle-orm";

import { db } from "../db/client.js";
import { members, staffNotificationPrefs } from "../db/schema/index.js";
import { roleCan, type Who } from "../lib/capabilities.js";
import { isStaffNotificationKey, staffNotification, STAFF_NOTIFICATIONS, type StaffNotificationDef } from "../lib/staff-notifications.js";
import { ServiceError, type Actor } from "./authz.js";
import { heldRoles, rolesFrom } from "./staff-roles.js";

/**
 * Who wants to be emailed about work waiting for them.
 *
 * The rows are OPT-INS (see the schema comment): a member of staff appears here
 * only because they ticked a box on their own account page. Nothing else in
 * Harbour is subscribed this way, which is why the table and this file exist
 * rather than a category folded into `member_email_prefs` — that one models
 * marketing consent, where absence means yes.
 */

/** What this member of staff may be offered, in the order the page draws them.
 *  Empty for a member with no staff role, which is what makes the whole card
 *  disappear rather than render an empty fieldset. */
export function offeredTo(who: Who): StaffNotificationDef[] {
  return STAFF_NOTIFICATIONS.filter((n) => roleCan(who, n.section, n.level));
}

/** The keys this person has switched on, filtered to what their role still
 *  allows — a stale row is not a subscription. */
export async function ownStaffNotifications(actor: Actor): Promise<Record<string, boolean>> {
  const offered = offeredTo(actor);
  const on: Record<string, boolean> = Object.fromEntries(offered.map((n) => [n.key, false]));
  if (!actor?.id || offered.length === 0) return on;
  const rows = await db.select({ kind: staffNotificationPrefs.kind }).from(staffNotificationPrefs).where(eq(staffNotificationPrefs.memberId, actor.id));
  for (const r of rows) if (r.kind in on) on[r.kind] = true;
  return on;
}

/**
 * Save the whole card in one write — the form posts every tick-box it drew, so
 * an unticked one is an unsubscribe rather than an absence.
 *
 * 🛑 ONLY WHAT THE ROLE ALLOWS. A hand-made POST naming a kind this person may
 * not act on is refused rather than quietly ignored: silently dropping it would
 * leave somebody believing they had subscribed.
 */
export async function setOwnStaffNotifications(actor: Actor, wanted: string[]): Promise<Record<string, boolean>> {
  if (!actor?.id) throw new ServiceError("forbidden", "Sign in to change this.");
  const offered = offeredTo(actor);
  const allowed = new Set(offered.map((n) => n.key));
  for (const key of wanted) {
    if (!isStaffNotificationKey(key) || !allowed.has(key)) throw new ServiceError("forbidden", "That isn't a notification you can receive.");
  }
  const on = new Set(wanted);
  const off = offered.filter((n) => !on.has(n.key)).map((n) => n.key);
  if (off.length) {
    await db.delete(staffNotificationPrefs).where(and(eq(staffNotificationPrefs.memberId, actor.id), inArray(staffNotificationPrefs.kind, off)));
  }
  if (on.size) {
    await db
      .insert(staffNotificationPrefs)
      .values([...on].map((kind) => ({ memberId: actor.id!, kind })))
      .onConflictDoNothing();
  }
  return ownStaffNotifications(actor);
}

/**
 * Who should be emailed about this kind, right now.
 *
 * 🛑 THE ROLE IS RE-ASKED HERE, not trusted from the row. Somebody moved off
 * People keeps their subscription row and must stop receiving: this email
 * carries an applicant's name, address and stated course, which is member data
 * their new role cannot open. Erased members are excluded for the obvious
 * reason; there is no `marketing_opt_in` check, because this is work rather than
 * marketing and they asked for it by name.
 */
export async function staffToNotify(kind: string): Promise<{ id: string; email: string }[]> {
  const def = staffNotification(kind);
  if (!def) return [];
  const rows = await db
    .select({ id: members.id, email: members.email, held: heldRoles })
    .from(staffNotificationPrefs)
    .innerJoin(members, eq(members.id, staffNotificationPrefs.memberId))
    .where(and(eq(staffNotificationPrefs.kind, kind), isNull(members.deletedAt)));
  return rows.filter((r) => roleCan(rolesFrom(r.held), def.section, def.level)).map((r) => ({ id: r.id, email: r.email }));
}
