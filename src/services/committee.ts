import { and, asc, eq, isNull, ne, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { committeeAppointments, committeePositions, members } from "../db/schema/index.js";
import { recordAudit } from "./audit.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { nameOf } from "../lib/member-name.js";
import { listedInDirectory } from "./directory.js";

// The Society's committee — admin-managed (replaces the hardcoded list). Public
// reads (the /committee page) need no auth; management (People → Committee) is
// People at Edit, the admin list People at View. Holding a post grants no staff
// role or permission: an executive post brings only the free event place
// (`isOnExco`), where the committee's free-ticket setting reaches the event. See db/schema/committee.ts for the model.

export type CommitteeHolder = {
  /** Linked member id, or null for a plain-name holder. */
  memberId: string | null;
  name: string;
  /** Public directory slug — only when the member is listed (else null). */
  slug: string | null;
  /** Headshot shown: they have one AND have switched "Show my photo on the
   *  committee page" on. Holding a post is not consent to publish a face. */
  hasPhoto: boolean;
  /** Formatted term, e.g. "2023–2026" / "Since 2023", or null when unset. */
  term: string | null;
};

/** Term label from the stored YYYY-MM-DD bounds (either or both optional). */
export function formatTerm(start: string | null, end: string | null): string | null {
  const sy = start ? start.slice(0, 4) : null;
  const ey = end ? end.slice(0, 4) : null;
  if (sy && ey) return `${sy}–${ey}`;
  if (sy) return `Since ${sy}`;
  if (ey) return `Until ${ey}`;
  return null;
}
export type CommitteePositionView = { id: string; title: string; mailbox: string | null; holders: CommitteeHolder[] };
export type CommitteeView = { exec: CommitteePositionView[]; subcommittee: CommitteePositionView[] };

const selectCommittee = {
  posId: committeePositions.id,
  title: committeePositions.title,
  grouping: committeePositions.grouping,
  mailbox: committeePositions.mailbox,
  posPos: committeePositions.position,
  appId: committeeAppointments.id,
  appPos: committeeAppointments.position,
  displayName: committeeAppointments.displayName,
  termStart: committeeAppointments.termStart,
  termEnd: committeeAppointments.termEnd,
  memberId: committeeAppointments.memberId,
  mFullName: members.fullName,
  mFirst: members.firstName,
  mLast: members.lastName,
  mEmail: members.email,
  mSlug: members.slug,
  mAvatar: members.avatarPath,
  mShowPhoto: members.showCommitteePhoto,
  mDeleted: members.deletedAt,
  mFiling: members.filingState,
};

/** The public committee — active positions grouped exec / subcommittee, each with
 *  its holders (member-linked → photo + directory link, else a plain name). */
export async function getCommittee(): Promise<CommitteeView> {
  const rows = await db
    .select({ ...selectCommittee, mListed: sql<boolean>`(${listedInDirectory()})` })
    .from(committeePositions)
    .leftJoin(committeeAppointments, eq(committeeAppointments.positionId, committeePositions.id))
    .leftJoin(members, eq(members.id, committeeAppointments.memberId))
    .where(eq(committeePositions.active, true))
    .orderBy(asc(committeePositions.position), asc(committeeAppointments.position));

  const byPos = new Map<string, { grouping: string; view: CommitteePositionView }>();
  for (const r of rows) {
    let entry = byPos.get(r.posId);
    if (!entry) {
      entry = { grouping: r.grouping, view: { id: r.posId, title: r.title, mailbox: r.mailbox, holders: [] } };
      byPos.set(r.posId, entry);
    }
    if (!r.appId) continue; // position with no appointment yet (mailbox only)
    // 🛑 AN ARCHIVED PERSON IS OFF THE PUBLIC PAGE, name override and all: archiving
    // takes them out of everything the public sees, and the appointment stays as
    // the Society's record (the admin list still shows it). Reinstating brings
    // them back with it.
    if (r.memberId != null && r.mFiling === "archived") continue;
    // A soft-deleted linked member falls back to the stored display name.
    const linked = r.memberId != null && r.mDeleted == null;
    // displayName is an override: when set it wins even for a linked member (an
    // honorific the record lacks); else the member's own name, else the plain name.
    const override = (r.displayName ?? "").trim();
    const memberName = nameOf({ fullName: r.mFullName, firstName: r.mFirst, lastName: r.mLast });
    const name = linked ? override || memberName : override;
    if (!name) continue;
    entry.view.holders.push({
      memberId: linked ? r.memberId : null,
      name,
      slug: linked && r.mListed ? (r.mSlug ?? null) : null,
      hasPhoto: linked && r.mShowPhoto === true && r.mAvatar != null,
      term: formatTerm(r.termStart, r.termEnd),
    });
  }

  const exec: CommitteePositionView[] = [];
  const subcommittee: CommitteePositionView[] = [];
  for (const { grouping, view } of byPos.values()) (grouping === "subcommittee" ? subcommittee : exec).push(view);
  return { exec, subcommittee };
}

// ── Admin management ──────────────────────────────────────────────────────────

export type AdminCommitteeAppointment = { id: string; memberId: string | null; displayName: string | null; memberName: string | null; memberEmail: string | null; termStart: string | null; termEnd: string | null; position: number };
export type AdminCommitteePosition = { id: string; title: string; grouping: string; mailbox: string | null; position: number; active: boolean; appointments: AdminCommitteeAppointment[] };

/** Every position (incl. inactive) with its appointments, for the admin manager. */
export async function listCommitteeForAdmin(actor: Actor): Promise<AdminCommitteePosition[]> {
  assertSection(actor, "people", "read");
  const rows = await db
    .select(selectCommittee)
    .from(committeePositions)
    .leftJoin(committeeAppointments, eq(committeeAppointments.positionId, committeePositions.id))
    .leftJoin(members, and(eq(members.id, committeeAppointments.memberId), isNull(members.deletedAt)))
    .orderBy(asc(committeePositions.grouping), asc(committeePositions.position), asc(committeeAppointments.position));

  const byPos = new Map<string, AdminCommitteePosition>();
  for (const r of rows) {
    let p = byPos.get(r.posId);
    if (!p) {
      p = { id: r.posId, title: r.title, grouping: r.grouping, mailbox: r.mailbox, position: r.posPos, active: true, appointments: [] };
      byPos.set(r.posId, p);
    }
    if (!r.appId) continue;
    p.appointments.push({
      id: r.appId,
      memberId: r.memberId,
      displayName: r.displayName,
      memberName: r.memberId ? nameOf({ fullName: r.mFullName, firstName: r.mFirst, lastName: r.mLast }) || null : null,
      memberEmail: r.memberId ? r.mEmail : null,
      termStart: r.termStart,
      termEnd: r.termEnd,
      position: r.appPos ?? 0,
    });
  }
  // `active` isn't in the projection above; fetch it cheaply in one pass.
  const actives = await db.select({ id: committeePositions.id, active: committeePositions.active }).from(committeePositions);
  const activeById = new Map(actives.map((a) => [a.id, a.active]));
  return [...byPos.values()].map((p) => ({ ...p, active: activeById.get(p.id) ?? true }));
}

export async function createPosition(actor: Actor, input: { title: string; grouping?: string; mailbox?: string | null }): Promise<{ id: string }> {
  assertSection(actor, "people", "write");
  const title = input.title.trim();
  if (!title) throw new ServiceError("invalid", "A role title is required.");
  const grouping = input.grouping === "subcommittee" ? "subcommittee" : "exec";
  // New positions sort to the end of their group (position = current group size).
  const inGroup = await db.select({ id: committeePositions.id }).from(committeePositions).where(eq(committeePositions.grouping, grouping));
  const [row] = await db
    .insert(committeePositions)
    .values({ title, grouping, mailbox: input.mailbox?.trim() || null, position: inGroup.length })
    .returning({ id: committeePositions.id });
  await recordAudit({ actor, action: "committee.post_added", subjectLabel: title, detail: { positionId: row!.id, grouping } });
  return { id: row!.id };
}

export async function updatePosition(
  actor: Actor,
  id: string,
  input: { title?: string; grouping?: string; mailbox?: string | null; position?: number; active?: boolean },
): Promise<boolean> {
  assertSection(actor, "people", "write");
  const set: Record<string, unknown> = {};
  if (input.title != null) {
    const t = input.title.trim();
    if (!t) throw new ServiceError("invalid", "A role title is required.");
    set.title = t;
  }
  if (input.grouping != null) set.grouping = input.grouping === "subcommittee" ? "subcommittee" : "exec";
  if (input.mailbox !== undefined) set.mailbox = input.mailbox?.trim() || null;
  if (input.position != null) set.position = input.position;
  if (input.active != null) set.active = input.active;
  if (Object.keys(set).length === 0) return true;
  const r = await db.update(committeePositions).set(set).where(eq(committeePositions.id, id)).returning({ id: committeePositions.id, title: committeePositions.title });
  if (r[0]) await recordAudit({ actor, action: "committee.post_changed", subjectLabel: r[0].title, detail: { positionId: id, ...set } });
  return r.length > 0;
}

export async function deletePosition(actor: Actor, id: string): Promise<boolean> {
  assertSection(actor, "people", "write");
  const r = await db.delete(committeePositions).where(eq(committeePositions.id, id)).returning({ id: committeePositions.id, title: committeePositions.title });
  if (r[0]) await recordAudit({ actor, action: "committee.post_deleted", subjectLabel: r[0].title, detail: { positionId: id } });
  return r.length > 0;
}

/** A post's title, for the Activity log's line about one of its appointments. */
async function postTitle(positionId: string): Promise<string | null> {
  const [p] = await db.select({ title: committeePositions.title }).from(committeePositions).where(eq(committeePositions.id, positionId)).limit(1);
  return p?.title ?? null;
}

/** Accept "YYYY-MM-DD" or empty/null (→ null); reject anything else. */
const cleanTermDate = (v: string | null | undefined): string | null => {
  if (v == null) return null;
  const t = v.trim();
  if (t === "") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) throw new ServiceError("invalid", "Term dates must be in YYYY-MM-DD form.");
  return t;
};

export async function addAppointment(
  actor: Actor,
  positionId: string,
  input: { memberId?: string | null; displayName?: string | null; termStart?: string | null; termEnd?: string | null },
): Promise<{ id: string } | null> {
  assertSection(actor, "people", "write");
  const [pos] = await db.select({ id: committeePositions.id, title: committeePositions.title }).from(committeePositions).where(eq(committeePositions.id, positionId)).limit(1);
  if (!pos) return null;
  const memberId = input.memberId || null;
  const displayName = input.displayName?.trim() || null;
  // A holder IS a person record. A bare name would create a committee member the
  // rest of Harbour could not see — not emailable, not taggable, not findable,
  // never linkable — against the one rule the data model is built on
  // (docs/people-model.md). Someone who is not a Society member still gets a person
  // record; that is what a membership-less person is for. Enforced here as well
  // as in the UI so a hand-made POST cannot route round it.
  // `displayName` survives as an OVERRIDE of a linked person's name (an honorific
  // the record does not carry), never as a substitute for one.
  if (!memberId) throw new ServiceError("invalid", "Choose a person. Create their record in People first if they do not have one.");
  const existing = await db.select({ id: committeeAppointments.id }).from(committeeAppointments).where(eq(committeeAppointments.positionId, positionId));
  const [row] = await db
    .insert(committeeAppointments)
    .values({ positionId, memberId, displayName, termStart: cleanTermDate(input.termStart), termEnd: cleanTermDate(input.termEnd), position: existing.length })
    .returning({ id: committeeAppointments.id, termStart: committeeAppointments.termStart, termEnd: committeeAppointments.termEnd });
  await recordAudit({ actor, action: "committee.appointed", subjectId: memberId, subjectLabel: pos.title, detail: { positionId, appointmentId: row!.id, termStart: row!.termStart, termEnd: row!.termEnd } });
  return { id: row!.id };
}

export async function updateAppointment(
  actor: Actor,
  id: string,
  input: { memberId?: string | null; displayName?: string | null; termStart?: string | null; termEnd?: string | null; position?: number },
): Promise<boolean> {
  assertSection(actor, "people", "write");
  const set: Record<string, unknown> = {};
  // Unlinking would recreate the orphan `addAppointment` now refuses — an
  // appointment with a name and no person behind it — through the back door.
  // Relinking to a different person is fine; clearing the link is not.
  if (input.memberId !== undefined) {
    if (!input.memberId) throw new ServiceError("invalid", "An appointment belongs to a person. Relink it, or remove it.");
    set.memberId = input.memberId;
  }
  if (input.displayName !== undefined) set.displayName = input.displayName?.trim() || null;
  if (input.termStart !== undefined) set.termStart = cleanTermDate(input.termStart);
  if (input.termEnd !== undefined) set.termEnd = cleanTermDate(input.termEnd);
  if (input.position != null) set.position = input.position;
  if (Object.keys(set).length === 0) return true;
  const r = await db.update(committeeAppointments).set(set).where(eq(committeeAppointments.id, id)).returning({ id: committeeAppointments.id, memberId: committeeAppointments.memberId, positionId: committeeAppointments.positionId });
  if (r[0]) await recordAudit({ actor, action: "committee.appointment_changed", subjectId: r[0].memberId, subjectLabel: await postTitle(r[0].positionId), detail: { appointmentId: id, ...set } });
  return r.length > 0;
}

export async function deleteAppointment(actor: Actor, id: string): Promise<boolean> {
  assertSection(actor, "people", "write");
  const r = await db.delete(committeeAppointments).where(eq(committeeAppointments.id, id)).returning({ id: committeeAppointments.id, memberId: committeeAppointments.memberId, positionId: committeeAppointments.positionId });
  if (r[0]) await recordAudit({ actor, action: "committee.appointment_ended", subjectId: r[0].memberId, subjectLabel: await postTitle(r[0].positionId), detail: { appointmentId: id } });
  return r.length > 0;
}

// ── ExCo membership ───────────────────────────────────────────────────────────
/**
 * Is this person on the Executive Committee?
 *
 * 🛑 DERIVED, never stored. ExCo is not a membership tier and not a tag — it is
 * "holds a position in the exec group", which the committee record already says
 * and the public /committee page already renders. A separate flag would be a
 * second copy of that fact, and a second copy drifts.
 *
 * Two consequences, both deliberate:
 *
 *  - **Exec only.** This is the free event place's test: subcommittee and
 *    volunteer roles (Bursaries, Trainees Hub, the newsletter, Journal,
 *    Technical Support) have no free place. Every post, exec or not, shows as
 *    its own badge on the member record (`committeePositionsFor`). Widening
 *    the free place is one word here.
 *
 *  - **No expiry.** `term_start`/`term_end` exist on an appointment and render
 *    on the public page, but NOTHING reads them, here included. The badge goes
 *    when somebody removes the appointment in the admin, and not before. That
 *    is a decision, not an omission: terms would need maintaining to be true,
 *    and a badge that expires off data nobody keeps would revoke the wrong
 *    person in silence.
 */
export async function isOnExco(memberId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: committeeAppointments.id })
    .from(committeeAppointments)
    .innerJoin(committeePositions, eq(committeePositions.id, committeeAppointments.positionId))
    .where(and(eq(committeeAppointments.memberId, memberId), eq(committeePositions.active, true), eq(committeePositions.grouping, "exec")))
    .limit(1);
  return row != null;
}

/** The positions this person holds, exec and subcommittee alike, in the order the
 *  committee page lists them.
 *
 *  For the member record, which draws one badge per post, and for `get_person`.
 *  Read-only on purpose; the committee page is the one place
 *  an appointment is edited, because only it can show you who holds a position
 *  already and whether the position takes more than one holder. */
export async function committeePositionsFor(memberId: string): Promise<{ title: string; grouping: string }[]> {
  return db
    .select({ title: committeePositions.title, grouping: committeePositions.grouping })
    .from(committeeAppointments)
    .innerJoin(committeePositions, eq(committeePositions.id, committeeAppointments.positionId))
    .where(and(eq(committeeAppointments.memberId, memberId), eq(committeePositions.active, true)))
    .orderBy(asc(committeePositions.grouping), asc(committeePositions.position));
}

/** Holds ANY active committee appointment — exec or subcommittee. A wider
 *  question than `isOnExco`, and a different one: this is who is offered "Show
 *  my photo on the committee page", where the ExCo badge is about what the
 *  person is entitled to. Kept beside its sibling so the two are read together
 *  rather than reinvented apart. */
export async function hasCommitteeAppointment(memberId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: committeeAppointments.id })
    .from(committeeAppointments)
    .innerJoin(committeePositions, eq(committeePositions.id, committeeAppointments.positionId))
    .where(and(eq(committeeAppointments.memberId, memberId), eq(committeePositions.active, true)))
    .limit(1);
  return row != null;
}

/** Their photo is on /committee, so public: they are not archived, hold an active appointment AND
 *  have switched "Show my photo on the committee page" on. */
export async function showsCommitteePhoto(memberId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: committeeAppointments.id })
    .from(committeeAppointments)
    .innerJoin(committeePositions, eq(committeePositions.id, committeeAppointments.positionId))
    .innerJoin(members, eq(members.id, committeeAppointments.memberId))
    .where(and(eq(committeeAppointments.memberId, memberId), eq(committeePositions.active, true), eq(members.showCommitteePhoto, true), ne(members.filingState, "archived")))
    .limit(1);
  return row != null;
}

/** The member's own committee-photo switch: offered only while they hold an
 *  appointment (`offered`), with its current answer. */
export async function ownCommitteePhoto(memberId: string): Promise<{ offered: boolean; on: boolean }> {
  if (!(await hasCommitteeAppointment(memberId))) return { offered: false, on: false };
  const [m] = await db.select({ on: members.showCommitteePhoto }).from(members).where(eq(members.id, memberId)).limit(1);
  return { offered: true, on: m?.on ?? false };
}

/** The member sets their own switch; staff never set it for them. Refused (false)
 *  for a signed-out caller or anyone without a committee appointment. */
export async function setOwnCommitteePhoto(actor: Actor, on: boolean): Promise<boolean> {
  const memberId = actor?.id;
  if (!memberId || !(await hasCommitteeAppointment(memberId))) return false;
  await db.update(members).set({ showCommitteePhoto: on }).where(eq(members.id, memberId));
  return true;
}
