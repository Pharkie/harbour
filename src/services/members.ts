import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { deriveStatus, type MemberStatus } from "../lib/member-status.js";
import { nameOf } from "../lib/member-name.js";
import { UUID_RE } from "../lib/ids.js";
import { contributionLabel } from "../lib/contributions.js";
import { refundStateOf } from "../lib/refund-state.js";
import { contributions, giftAidDeclarations, memberNotes, members } from "../db/schema/index.js";
import { assertCan, assertSection, assertSuperadmin, ServiceError, type Actor } from "./authz.js";
import { assertNotLastSuperadmin } from "./staff-logins.js";
import { heldRoles, rolesFrom, setStaffRoles } from "./staff-roles.js";
import { isStaffRole, OFFERED_STAFF_ROLES } from "../lib/capabilities.js";
import { MEMBER_ROLES, ROLE_LABEL, type AdminMemberFull, type AdminMemberRecord, type MemberNote, type MemberRole } from "../lib/member-admin.js";
import { fmtDate } from "./members-list.js";
import { getMemberForAdmin } from "./members-record.js";

// Service layer for members: the only place member queries and the rules around
// them live. Authorization is enforced HERE (not just at the REST edge) so the
// in-process SSR path can't bypass it — see tech-design.md "API-first, layered".

// Re-exported for importers that take them from here (the REST route, unit
// tests); they live in authz.ts.
export { ServiceError, type Actor } from "./authz.js";

// One row of the People list (matches src/admin/data.ts `Member`). Declared in
// lib/people-list.ts beside the table that classifies each field of it, so the
// admin draws from the same classification the service cuts with.
export type { MemberRecord, PeopleRow } from "../lib/people-list.js";

// A "member" is someone with a LIVE membership: active, or cancelled and paid
// through to a date still ahead (switching auto-renewal off does not end a
// membership). Lapsed, and cancelled once that date has passed, are "Former
// member": an ex-member, NOT a member. Pending is a started-but-unpaid join
// (not a member yet).
// MemberStatus + deriveStatus live in lib/member-status (shared with the admin
// bundle, where they also colour status tags). Re-exported for this module's
// existing importers (account, campaigns).
export { deriveStatus, type MemberStatus };

// The admin member-record contract (AdminMemberFull, MemberNote, roles) is
// shared vocabulary with the admin island, so the canonical copy lives in
// lib/member-admin.ts; re-exported here for service-side callers.
export { MEMBER_ROLES, ROLE_LABEL };
export type { AdminMemberFull, AdminMemberRecord, MemberNote, MemberRole };

// What moved out of this file lives beside it; every name it exported before
// is re-exported here, so callers import from `services/members.ts` as ever.
export { listMembers, queryPeople, listMembersForMap, activeMemberCount } from "./members-list.js";
export type { MemberMapPin } from "./members-list.js";
export { getMemberForAdmin } from "./members-record.js";
export { PHOTO_TYPES, MAX_PHOTO_BYTES, photoRefusal, uploadMemberPhoto, removeMemberPhoto, getMemberPhoto } from "./members-photo.js";
export type { PhotoUploadResult } from "./members-photo.js";
export { MEMBER_UPDATE_ACCESS, STAFF_LISTING_REFUSED, KEY_LISTING_REFUSED, assertKeyMayChangeMember, updateMember } from "./members-update.js";
export type { MemberUpdate } from "./members-update.js";
export { findOrCreateMemberByEmail, createMember } from "./members-create.js";
export type { NewMemberInput } from "./members-create.js";
export { HISTORY_ACCESS, ATTENDANCE_KINDS, getMemberHistory } from "./members-history.js";
export type { HistoryGroup, HistoryEntry, HistorySource } from "./members-history.js";

/** Change a member's role: `member` takes their access away, a staff role
 *  makes it their only one. See `setMemberRoles`. */
export async function setMemberRole(actor: Actor, id: string, role: string): Promise<AdminMemberRecord | null> {
  assertSuperadmin(actor);
  if (!MEMBER_ROLES.includes(role as MemberRole)) return null;
  return setMemberRoles(actor, id, role === "member" ? [] : [role]);
}

/** Give a person exactly `roles`, their access being the sum of them; none
 *  takes it away. Superadmin only: staff roles below superadmin can't grant
 *  access. Refuses to take superadmin from the last one, so the system can
 *  never be locked out. Null for no such person or an unknown role. */
export async function setMemberRoles(actor: Actor, id: string, roles: readonly string[]): Promise<AdminMemberRecord | null> {
  assertSuperadmin(actor);
  if (!UUID_RE.test(id) || !roles.every(isStaffRole)) return null;
  const next = roles.filter(isStaffRole);
  const [target] = await db.select({ held: heldRoles }).from(members).where(and(eq(members.id, id), isNull(members.deletedAt))).limit(1);
  if (!target) return null;
  const was = rolesFrom(target.held);
  // A role of a module that is off here is not given; one already held is kept.
  if (next.some((r) => !OFFERED_STAFF_ROLES.includes(r) && !was.roles.includes(r))) throw new ServiceError("invalid", "That role isn’t available here.");
  if (was.roles.includes("superadmin") && !next.includes("superadmin")) await assertNotLastSuperadmin(id, "Can’t remove the last superadmin.");
  await db.transaction((tx) => setStaffRoles(tx, id, next));
  // The single most consequential change in the admin: a role grant hands someone
  // access to every member's data.
  const { recordAudit } = await import("./audit.js");
  const [who] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(eq(members.id, id)).limit(1);
  await recordAudit({
    actor,
    action: "member.role_changed",
    subjectId: id,
    subjectLabel: who ? nameOf(who) : null,
    detail: { from: was.roles.length ? was.roles : "member", to: next.length ? [...new Set(next)] : "member" },
  });
  return getMemberForAdmin(actor, id);
}

export async function listNotes(actor: Actor, memberId: string): Promise<MemberNote[]> {
  assertSection(actor, "people", "write");
  if (!UUID_RE.test(memberId)) return [];
  const rows = await db.select().from(memberNotes).where(eq(memberNotes.memberId, memberId)).orderBy(desc(memberNotes.createdAt));
  return rows.map((n) => ({ id: n.id, author: n.author, body: n.body, when: fmtDate(n.createdAt) }));
}

export async function addNote(actor: Actor, memberId: string, body: string, author: string): Promise<MemberNote | null> {
  assertSection(actor, "people", "write");
  if (!UUID_RE.test(memberId) || !body.trim()) return null;
  const [row] = await db.insert(memberNotes).values({ memberId, body: body.trim(), author }).returning();
  if (!row) return null;
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action: "member.note_added", subjectId: memberId });
  return { id: row.id, author: row.author, body: row.body, when: fmtDate(row.createdAt) };
}

/** Remove a staff note. Scoped to the member so an id can't delete another's note. Admin-only. */
export async function deleteNote(actor: Actor, memberId: string, noteId: string): Promise<boolean> {
  assertSection(actor, "people", "write");
  if (!UUID_RE.test(memberId) || !UUID_RE.test(noteId)) return false;
  const gone = await db
    .delete(memberNotes)
    .where(and(eq(memberNotes.id, noteId), eq(memberNotes.memberId, memberId)))
    .returning({ id: memberNotes.id, author: memberNotes.author, createdAt: memberNotes.createdAt });
  if (gone.length === 0) return false;
  // Who wrote it and when, never its words: a deleted note leaves which one it was.
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action: "member.note_deleted", subjectId: memberId, detail: { noteId, author: gone[0]!.author, addedAt: gone[0]!.createdAt.toISOString() } });
  return true;
}

// ── Payments (real contributions, for the member record) ───────────────────

export type MemberPayment = {
  id: string;
  when: string;
  type: string;
  label: string;
  amountPennies: number;
  status: string;
  stripeRef: string | null;
  /** When Gift Aid was DECLARED on this payment, or null. Declared is not
   *  claimed (§45) — `gift_aid_declarations.claim_id` is the other fact and it
   *  is deliberately not folded in here, because a row that said "Gift Aid ✓"
   *  would let the two be read as one. */
  giftAidDeclaredAt: string | null;
};

/** A member's payment history (all `contributions` rows), newest first.
 *  Every kind of money is in it, gifts and their Gift Aid declarations too, so
 *  it asks for both rows of the matrix. The superadmin, the Membership
 *  secretary and the Treasurer hold them (#750). */
export async function paymentsByMemberForAdmin(actor: Actor, memberId: string): Promise<MemberPayment[]> {
  assertCan(actor, "person.payments", "read");
  assertCan(actor, "person.donations", "read");
  if (!UUID_RE.test(memberId)) return [];
  const rows = await db
    .select({
      id: contributions.id,
      type: contributions.type,
      amountPennies: contributions.amountPennies,
      status: contributions.status,
      refundNote: contributions.refundNote,
      stripePaymentIntentId: contributions.stripePaymentIntentId,
      createdAt: contributions.createdAt,
      giftAidDeclaredAt: giftAidDeclarations.declaredAt,
      recording: sql<boolean>`(${contributions.metadata}->>'recording') = 'true'`,
    })
    .from(contributions)
    .leftJoin(giftAidDeclarations, eq(giftAidDeclarations.contributionId, contributions.id))
    .where(eq(contributions.memberId, memberId))
    .orderBy(desc(contributions.createdAt));
  return rows.map((r) => ({
    id: r.id,
    when: fmtDate(r.createdAt),
    type: r.type,
    label: r.recording ? "Recording" : contributionLabel(r.type),
    amountPennies: r.amountPennies,
    status: r.status,
    refund: refundStateOf(r.refundNote, r.status),
    stripeRef: r.stripePaymentIntentId,
    giftAidDeclaredAt: r.giftAidDeclaredAt ? fmtDate(r.giftAidDeclaredAt) : null,
  }));
}
