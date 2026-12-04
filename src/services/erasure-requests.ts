import { and, desc, eq, isNull } from "drizzle-orm";

import { db } from "../db/client.js";
import { erasureRequests, memberRoles, members, memberships, membershipTiers } from "../db/schema/index.js";
import { UUID_RE } from "../lib/ids.js";
import { archiveMember } from "./member-archive.js";
import { assertMayEndStaffLogin } from "./staff-logins.js";
import { recordAudit } from "./audit.js";
import { assertCan, assertSection, ServiceError, type Actor } from "./authz.js";
import { ARRIVAL_ROUTES, isArrivalRoute, membershipSetToEnd, type ArrivalRoute, type ErasureArchiveOutlook } from "../lib/erasure.js";
import { isStaffRole } from "../lib/capabilities.js";
import { liveMembership } from "./membership-check.js";
import { nameOf } from "../lib/member-name.js";
import { londonDayKey, londonLocalToUtc, londonTime } from "../lib/format.js";

// Logged erasure requests (design Rev B §30, §41).
//
// The interface deliberately cannot discharge every request: erasing is capped at
// one record and requests routinely cover more than one, or records in
// systems Harbour does not own. So this makes the request visible and clocked
// rather than pretending it has been executed.

export type ErasureRequest = {
  id: string;
  memberId: string | null;
  personLabel: string;
  receivedAt: string;
  dueAt: string;
  arrivedVia: ArrivalRoute;
  covers: string | null;
  loggedByLabel: string;
  dischargedAt: string | null;
  dischargedNote: string | null;
  /** Days until due; negative once overdue. Null once discharged. */
  daysLeft: number | null;
};

/**
 * One month from arrival, CLAMPED TO THE END OF THE MONTH.
 *
 * A calendar month, not 30 days: the statutory period is "one month", and a
 * 30-day approximation is wrong in both directions depending on the month.
 *
 * 🛑 The clamp matters: `setMonth(+1)` on 31 January gives 3 March, because 31
 * February does not exist and JavaScript rolls over, which lengthens a deadline
 * the Society is held to. 31 January + one month is 28 February.
 *
 * 🛑 LONDON'S CALENDAR, NOT THE SERVER'S. The month is counted on the London
 * day the request arrived and the due instant keeps its London time of day.
 * Local-time getters run in UTC in production (no `TZ`), where a request at
 * 23:30 GMT on 28 February would fall due at 00:30 BST on 29 March, a day late.
 */
export function dueDateFor(receivedAt: Date): Date {
  const [y, m, d] = londonDayKey(receivedAt).split("-").map(Number);
  // `m` counts from 1, so as a `Date.UTC` month it is already the next one; day
  // 0 of the month after that is the target month's last day.
  const lastDayOfTargetMonth = new Date(Date.UTC(y!, m! + 1, 0)).getUTCDate();
  const dueDay = new Date(Date.UTC(y!, m!, Math.min(d!, lastDayOfTargetMonth))).toISOString().slice(0, 10);
  const subMinute = ((receivedAt.getTime() % 60_000) + 60_000) % 60_000;
  return new Date(londonLocalToUtc(`${dueDay}T${londonTime(receivedAt)}`).getTime() + subMinute);
}

const DAY = 86_400_000;

const toView = (r: typeof erasureRequests.$inferSelect, now: Date): ErasureRequest => ({
  id: r.id,
  memberId: r.memberId,
  personLabel: r.personLabel,
  receivedAt: r.receivedAt.toISOString(),
  dueAt: r.dueAt.toISOString(),
  arrivedVia: (isArrivalRoute(r.arrivedVia) ? r.arrivedVia : "email"),
  covers: r.covers,
  loggedByLabel: r.loggedByLabel,
  dischargedAt: r.dischargedAt?.toISOString() ?? null,
  dischargedNote: r.dischargedNote,
  // Round TOWARDS the deadline in both directions: ceil on days remaining (part
  // of a day left is still a day you have), floor once past it (part of a day
  // over IS overdue). Plain Math.ceil returns -0 for a small negative, which JSON
  // serialises as 0, so the chip's `daysLeft < 0` would read the first overdue
  // day as "due today".
  daysLeft: r.dischargedAt ? null : ((ms) => (ms >= 0 ? Math.ceil(ms / DAY) : Math.floor(ms / DAY)))(r.dueAt.getTime() - now.getTime()),
});

/**
 * Log a request, and ARCHIVE THE RECORD IMMEDIATELY.
 *
 * The archive is the point, not a convenience. While a request is open the
 * person leaves the public directory and every mailing straight away; waiting
 * for the erasure to be executed would leave the Society publishing and mailing
 * somebody who has asked to be forgotten.
 */
export async function logErasureRequest(
  actor: Actor,
  memberId: string,
  input: { receivedAt: Date; arrivedVia: string; covers?: string | null },
): Promise<ErasureRequest> {
  assertSection(actor, "people", "write");
  if (!UUID_RE.test(memberId)) throw new ServiceError("not_found", "No such person.");
  if (!isArrivalRoute(input.arrivedVia)) {
    throw new ServiceError("invalid", `How did the request arrive? One of: ${ARRIVAL_ROUTES.map((r) => r.label).join(", ")}.`);
  }
  if (Number.isNaN(input.receivedAt.getTime())) throw new ServiceError("invalid", "When did the request arrive?");
  // Logging one archives the record, below: checked first, so a refusal logs nothing.
  await assertMayEndStaffLogin(actor, memberId, "archive");

  const [person] = await db
    .select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName })
    .from(members)
    .where(eq(members.id, memberId))
    .limit(1);
  if (!person) throw new ServiceError("not_found", "No such person.");

  const [staff] = actor?.id
    ? await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(eq(members.id, actor.id)).limit(1)
    : [undefined];

  const personLabel = nameOf(person);
  const [row] = await db
    .insert(erasureRequests)
    .values({
      memberId,
      personLabel,
      receivedAt: input.receivedAt,
      dueAt: dueDateFor(input.receivedAt),
      arrivedVia: input.arrivedVia,
      covers: input.covers?.trim() || null,
      loggedBy: actor?.id ?? null,
      // A name against the logging, not an assignment of the duty.
      loggedByLabel: (staff && nameOf(staff)) || "the office",
    })
    .returning();

  // Immediately, and with a reason that says why on the record itself.
  await archiveMember(actor, memberId, { reason: "Erasure request logged" });

  await recordAudit({
    actor,
    action: "member.erasure_requested",
    subjectId: memberId,
    subjectLabel: personLabel,
    detail: { receivedAt: input.receivedAt.toISOString(), dueAt: row!.dueAt.toISOString(), arrivedVia: input.arrivedVia },
  });

  return toView(row!, new Date());
}

/** Every request for one person, newest first. Record history and data
 *  requests (`person.records`): who has asked to be erased is not the Events
 *  or the Emails admin's. */
export async function erasureRequestsFor(actor: Actor, memberId: string, now: Date = new Date()): Promise<ErasureRequest[]> {
  assertCan(actor, "person.records", "read");
  if (!UUID_RE.test(memberId)) return [];
  const rows = await db.select().from(erasureRequests).where(eq(erasureRequests.memberId, memberId)).orderBy(desc(erasureRequests.receivedAt));
  return rows.map((r) => toView(r, now));
}

/**
 * Every OPEN request, for the due chip in People. One query for the whole list
 * rather than one per row.
 *
 * TWO groups, because a request can outlive the person it is about:
 *  · `byMember` — the person still has a record, so the request can decorate
 *    their row. Several open requests for one person collapse to the newest,
 *    which is all a row can show; `openCount` counts the REQUESTS, so the chip
 *    can say "3 requests due" when three were logged against two people.
 *  · `unattached` — the record has been erased (`member_id` is `set null`) but
 *    nobody has recorded the request as discharged. 🛑 This is the dangerous
 *    one: an undischarged statutory obligation with no row to hang off. It must
 *    stay counted and visible until it is discharged, or erasing the person
 *    silently un-counts an open request.
 */
export type OpenErasureRequests = {
  byMember: Map<string, ErasureRequest>;
  unattached: ErasureRequest[];
  /** Open REQUESTS, not people — both groups, nothing collapsed. */
  openCount: number;
  overdueCount: number;
};

export async function openErasureRequests(actor: Actor, now: Date = new Date()): Promise<OpenErasureRequests> {
  // Record history and data requests, as one person's are (`erasureRequestsFor`
  // above), and the whole list's as well, because it names people.
  assertCan(actor, "people.list", "read");
  assertCan(actor, "person.records", "read");
  const rows = await db.select().from(erasureRequests).where(isNull(erasureRequests.dischargedAt)).orderBy(desc(erasureRequests.receivedAt));
  const byMember = new Map<string, ErasureRequest>();
  const unattached: ErasureRequest[] = [];
  for (const r of rows) {
    const view = toView(r, now);
    if (r.memberId) {
      // Newest first from the query, so the first one seen wins the row.
      if (!byMember.has(r.memberId)) byMember.set(r.memberId, view);
    } else unattached.push(view);
  }
  const all = rows.map((r) => toView(r, now));
  return { byMember, unattached, openCount: all.length, overdueCount: all.filter((v) => (v.daysLeft ?? 0) < 0).length };
}

/**
 * Record that a request has been met.
 *
 * The row is NOT deleted and the due date stays on it. A discharged
 * request has to remain readable: "we received this on the 3rd and completed it
 * on the 19th" is the answer to a question the Society may be asked years later,
 * and it is the only place that answer exists.
 */
export async function dischargeErasureRequest(actor: Actor, id: string, note?: string | null): Promise<boolean> {
  assertSection(actor, "people", "write");
  if (!UUID_RE.test(id)) return false;
  const [row] = await db
    .update(erasureRequests)
    .set({ dischargedAt: new Date(), dischargedNote: note?.trim() || null })
    .where(and(eq(erasureRequests.id, id), isNull(erasureRequests.dischargedAt)))
    .returning({ id: erasureRequests.id, memberId: erasureRequests.memberId, personLabel: erasureRequests.personLabel });
  if (!row) return false;
  await recordAudit({ actor, action: "member.erasure_discharged", subjectId: row.memberId, subjectLabel: row.personLabel, detail: { note: note ?? null } });
  return true;
}

/**
 * What logging a request does to this record, decided ONCE, here, for the
 * record's dialog (`AdminMemberFull.erasureArchive`) and a key's hold
 * (services/agent-wide-changes.ts), so the two cannot disagree.
 *
 * "ending" only when the auto-archive WILL file the record away after the
 * membership ends: every live row is set to end (`membershipSetToEnd`) and
 * the record holds no staff role, which the job never archives
 * (services/auto-archive.ts).
 */
export async function erasureArchiveOutlook(memberId: string, now: Date = new Date()): Promise<ErasureArchiveOutlook> {
  const live = await db
    .select({
      status: memberships.status,
      renewalType: memberships.renewalType,
      stripeSubscriptionId: memberships.stripeSubscriptionId,
      cancelAt: memberships.cancelAt,
      currentPeriodEnd: memberships.currentPeriodEnd,
      pricePennies: membershipTiers.pricePennies,
    })
    .from(memberships)
    .leftJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(and(eq(memberships.memberId, memberId), liveMembership(now)));
  if (live.length > 0) {
    if (!live.every(membershipSetToEnd)) return "live";
    const roles = await db.select({ role: memberRoles.role }).from(memberRoles).where(eq(memberRoles.memberId, memberId));
    return roles.some((r) => isStaffRole(r.role)) ? "live" : "ending";
  }
  const [joining] = await db.select({ id: memberships.id }).from(memberships).where(and(eq(memberships.memberId, memberId), eq(memberships.status, "pending"))).limit(1);
  return joining ? "pending" : null;
}
