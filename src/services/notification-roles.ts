import { and, eq, gte, inArray, isNull, lte, ne, or } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { committeeAppointments, committeePositions, members } from "../db/schema/index.js";
import { can, holdsRole } from "../lib/capabilities.js";
import { isEmailAddress } from "../lib/email-address.js";
import { londonDayKey } from "../lib/format.js";
import type { NotificationRole } from "../lib/notifications.js";
import { assertNotViaKey, assertSignedIn, assertStaff, type Actor } from "./authz.js";

// Positions have generated IDs and editable titles. A missing or ambiguous
// position must never route work to an arbitrary person or mailbox.
const titles = { membership: "Membership Secretary", treasurer: "Treasurer" } as const;
const roles = Object.keys(titles) as NotificationRole[];

async function positions(tx: DbOrTx = db) {
  const rows = await tx.select({ id: committeePositions.id, title: committeePositions.title, mailbox: committeePositions.mailbox })
    .from(committeePositions)
    .where(and(eq(committeePositions.active, true), inArray(committeePositions.title, Object.values(titles))));
  return roles.flatMap((role) => {
    const matches = rows.filter((row) => row.title === titles[role]);
    return matches.length === 1 ? [{ ...matches[0]!, role }] : [];
  });
}

export async function notificationMailbox(role: NotificationRole): Promise<string | null> {
  const address = (await positions()).find((position) => position.role === role)?.mailbox?.trim();
  return address && isEmailAddress(address) ? address : null;
}

export async function notificationAccess(actor: Actor, tx: DbOrTx = db): Promise<{ roles: NotificationRole[]; duplicates: boolean; money: boolean }> {
  assertNotViaKey(actor);
  assertSignedIn(actor);
  assertStaff(actor);
  const money = can(actor, "money", "edit");
  if (holdsRole(actor, "superadmin")) return { roles: [...roles], duplicates: true, money };
  const membership = can(actor, "person.membership", "edit") && can(actor, "person.payments", "read");
  if (!membership && !money) return { roles: [], duplicates: false, money: false };

  const today = londonDayKey(new Date());
  const appointments = await tx.select({ id: committeeAppointments.positionId })
    .from(committeeAppointments)
    .innerJoin(members, eq(members.id, committeeAppointments.memberId))
    .where(and(
      eq(committeeAppointments.memberId, actor!.id!),
      ne(members.filingState, "archived"), isNull(members.deletedAt), isNull(members.archivedAt),
      or(isNull(committeeAppointments.termStart), lte(committeeAppointments.termStart, today)),
      or(isNull(committeeAppointments.termEnd), gte(committeeAppointments.termEnd, today)),
    ));
  const held = (await positions(tx))
    .filter(({ id, role }) => (role === "membership" ? membership : money) && appointments.some((a) => a.id === id))
    .map(({ role }) => role);
  return { roles: held, duplicates: held.includes("membership") && can(actor, "people.list", "read") && can(actor, "person.records", "read"), money };
}
