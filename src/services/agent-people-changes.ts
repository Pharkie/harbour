
import { and, eq, isNotNull, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { auditLog, authCredentials, members, memberships, memberTwoFactor, sessions } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { UUID_RE } from "../lib/ids.js";
import { nameOf } from "../lib/member-name.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import type { MemberLink } from "./member-links.js";
import { liveMembership } from "./membership-check.js";

// PEOPLE'S HELD CHANGES THAT CAN'T BE UNDONE (phase 3a): merging two records
// (`merge_people`) and archiving or reinstating one (`archive_person`). Built
// as phase C's are (services/agent-wide-changes.ts):
//
//   assert…   the service's own gate, then everything that would refuse the
//             change, run before the hold (services/agent-people-holds.ts
//             `check`) and again when it runs;
//   …Subject  what the owner reads, from Harbour's own records, with a
//             SNAPSHOT of both records as they were asked about, so an edit
//             in between voids the yes;
//   …ForKey   the change itself, through the service the People screens use
//             (services/member-merge.ts, services/member-archive.ts), as the
//             key's actor, audited "via key".
//
// 🛑 A STAFF RECORD IS REFUSED TO EVERY KEY. Merging one ends its sign-in and
// archiving one takes its roles (risk 4): a superadmin does either, signed in.
// Erasing stays signed in too (P30): nothing here reaches it.

type Executor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

const personInHarbour = (id: string): string => `${baseUrl()}/admin/people/${id}`;
const DUPLICATES = (): string => `${baseUrl()}/admin/duplicates`;

/** A person as these changes read them, with their staff roles, or null. */
export async function personOf(memberId: string) {
  if (!UUID_RE.test(memberId)) return null;
  const { heldRoles, rolesFrom } = await import("./staff-roles.js");
  const [p] = await db
    .select({
      id: members.id,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
      email: members.email,
      deletedAt: members.deletedAt,
      filingState: members.filingState,
      archivedAt: members.archivedAt,
      directoryOptIn: members.directoryOptIn,
      marketingOptIn: members.marketingOptIn,
      updatedAt: members.updatedAt,
      createdAt: members.createdAt,
      held: heldRoles,
    })
    .from(members)
    .where(eq(members.id, memberId))
    .limit(1);
  if (!p || p.deletedAt) return null;
  return { ...p, name: nameOf(p), staff: rolesFrom(p.held).roles };
}
type Person = NonNullable<Awaited<ReturnType<typeof personOf>>>;

/** 🛑 COUNTED AS A READ before anything about them shapes the answer. */
export async function countRead(actor: Actor, ids: string[]): Promise<void> {
  const real = ids.filter((id) => UUID_RE.test(id));
  if (real.length === 0) return;
  const { countPeopleRead } = await import("./api-key-guard.js");
  const read = await countPeopleRead(actor, real);
  if (!read.ok) throw new ServiceError("rate_limited", read.error);
}

/** Whether a person holds a live membership (a paid-through cancellation
 *  counts), and, with `pending`, a join still in flight: what archiving
 *  refuses (services/member-archive.ts). */
async function holdsLive(memberId: string, pending = false): Promise<boolean> {
  const now = new Date();
  const live = pending ? or(eq(memberships.status, "pending"), liveMembership(now)) : liveMembership(now);
  const rows = await db.select({ id: memberships.id }).from(memberships).where(and(eq(memberships.memberId, memberId), live)).limit(1);
  return rows.length > 0;
}

// ── Merging two records ──────────────────────────────────────────────────────

/** Whether a person has ever signed in: a password set, a session, a
 *  two-factor setup, or anything they did themselves in the audit log. */
export async function hasSignedIn(memberId: string, ex: Executor = db): Promise<boolean> {
  const found = await Promise.all([
    ex.select({ id: authCredentials.id }).from(authCredentials).where(and(eq(authCredentials.memberId, memberId), isNotNull(authCredentials.hashedPassword))).limit(1),
    ex.select({ id: sessions.id }).from(sessions).where(eq(sessions.memberId, memberId)).limit(1),
    ex.select({ id: memberTwoFactor.memberId }).from(memberTwoFactor).where(eq(memberTwoFactor.memberId, memberId)).limit(1),
    ex.select({ id: auditLog.id }).from(auditLog).where(eq(auditLog.actorId, memberId)).limit(1),
  ]);
  return found.some((rows) => rows.length > 0);
}

/**
 * What each column the merge moves or regroups (services/member-links.ts)
 * means for whether a record is in use. A row in any of them is use, named
 * by its `label`, except where `unless` says the row is nobody's use: a
 * pending join, a payment at £0 or refunded, the address the record holds now. "counted" is a statistic only
 * (an email sent, a preference, an imported message): no use.
 * tests/unit/merge-away.test.ts fails on a moved column missing here.
 */
export type AwayRule = { label: string; unless?: "pending" | "unpaid" | "current" } | "counted";
const STAFF_WORK: AwayRule = { label: "has done staff work in Harbour" };
export const MERGE_AWAY: Record<string, AwayRule> = {
  "contributions.member_id": { label: "holds a payment", unless: "unpaid" },
  "gift_aid_declarations.member_id": { label: "holds a Gift Aid declaration" },
  "journal_authors.member_id": { label: "is a journal author" },
  "event_tickets.member_id": { label: "holds an event place" },
  "event_recording_tickets.member_id": { label: "holds a bought recording" },
  "directory_enquiries.member_id": { label: "has Find a therapist enquiries" },
  "memberships.member_id": { label: "holds a membership", unless: "pending" },
  "membership_periods.member_id": { label: "holds a membership" },
  "membership_tier_changes.member_id": { label: "holds a membership" },
  "event_organisers.member_id": { label: "organises an event" },
  "event_people.member_id": { label: "is named on an event" },
  "event_proposals.member_id": { label: "made an event proposal" },
  "event_proposals.guest_record_id": { label: "has a proposal under a former address" },
  "event_waiting_list.member_id": { label: "is waiting for an event place" },
  "cpd_certificate_numbers.member_id": { label: "holds a CPD certificate" },
  "member_notes.member_id": { label: "has staff notes" },
  "mailchimp_former_addresses.member_id": { label: "has a former email address recorded", unless: "current" },
  "member_communications.member_id": "counted",
  "email_recipients.member_id": "counted",
  "member_email_prefs.member_id": "counted",
  "member_affiliations.member_id": { label: "has a training or current institution" },
  "committee_appointments.member_id": { label: "holds a committee appointment" },
  "accreditation_submissions.member_id": { label: "holds a UKCP renewal" },
  "supervision_arrangements.confirmed_by_member_id": { label: "has confirmed supervision for a member" },
  "journal_issue_editors.member_id": { label: "edited a journal issue" },
  "archive_reviews.reviewer_id": { label: "has reviewed journal articles" },
  "equality_prompts.member_id": { label: "has been asked the equality questions" },
  "member_onboarding.member_id": { label: "has started joining" },
  "event_proposal_claims.member_id": { label: "has a proposal waiting to be added" },
  "event_feedback_respondents.member_id": { label: "has given feedback on an event" },
  "event_feedback_responses.member_id": { label: "has given feedback on an event" },
  "erasure_requests.member_id": { label: "has an erasure request" },
  "erasure_requests.logged_by": STAFF_WORK,
  "members.archived_by": STAFF_WORK,
  "memberships.introductory_approved_by": STAFF_WORK,
  "membership_tier_changes.actor_id": STAFF_WORK,
  "accreditation_reviews.officer_id": STAFF_WORK,
  "accreditation_admin_items.author_id": STAFF_WORK,
  "event_proposals.decided_by": STAFF_WORK,
  "event_proposal_calls.scheduled_by": STAFF_WORK,
  "event_messages.sent_by": STAFF_WORK,
  "journal_issue_calls.scheduled_by": STAFF_WORK,
  "journal_archive_builds.requested_by": STAFF_WORK,
  "journal_issue_builds.requested_by": STAFF_WORK,
  "email_campaigns.scheduled_by": STAFF_WORK,
  "email_campaign_templates.created_by": STAFF_WORK,
  "system_email_overrides.updated_by": STAFF_WORK,
  "extension_settings.updated_by": STAFF_WORK,
  "site_pages.published_by": STAFF_WORK,
  "site_pages.updated_by": STAFF_WORK,
  "site_page_versions.published_by": STAFF_WORK,
  "site_files.uploaded_by": STAFF_WORK,
  "site_files_bin.deleted_by": STAFF_WORK,
  "content_links.marked_by": STAFF_WORK,
  "saved_views.owner_id": STAFF_WORK,
  "ai_access.granted_by": STAFF_WORK,
  "api_keys.paused_by": STAFF_WORK,
  "agent_changes.owner_id": STAFF_WORK,
  "agent_changes.undone_by": STAFF_WORK,
  "agent_changes.subject_id": { label: "was changed by an AI agent" },
};

/** The columns the merge moves or regroups onto the record kept. */
export const movedRefs = (links: Record<string, MemberLink>): string[] => Object.entries(links).filter(([, l]) => l.merge === "move" || Array.isArray(l.merge)).map(([ref]) => ref);

/**
 * Why a record is in use, as the end of a sentence about it ("has signed in"),
 * or null when nobody uses it: never signed in, no customer at Stripe, and no
 * row in any column the merge moves, but a pending join, a payment at £0 or
 * refunded, and the counted statistics. 🛑 A moved column with no rule counts
 * as use: fail closed.
 *
 * `except` is for a speaker's address corrected from the event's editor
 * (services/event-speaker-email.ts): their entry on that event is not use, nor
 * is an address that correction itself left for the mailing list (recorded in
 * the same transaction as its audit entry, so at the same instant).
 */
export async function recordUse(memberId: string, ex: Executor = db, except?: { eventId: string; actorId: string }): Promise<string | null> {
  if (await hasSignedIn(memberId, ex)) return "has signed in";
  // A customer at Stripe: the merge carries no card or subscription across.
  const [customer] = await ex.select({ id: members.id }).from(members).where(and(eq(members.id, memberId), isNotNull(members.stripeCustomerId))).limit(1);
  if (customer) return "is a customer at Stripe";
  const { MEMBER_LINKS, splitRef } = await import("./member-links.js");
  const found = await Promise.all(
    movedRefs(MEMBER_LINKS).map(async (ref) => {
      const rule = MERGE_AWAY[ref] ?? { label: `is in use: ${splitRef(ref)[0].replace(/_/g, " ")}` };
      if (rule === "counted") return null;
      const [table, column] = splitRef(ref);
      const unless = rule.unless === "pending" ? sql` and status <> 'pending'` : rule.unless === "unpaid" ? sql` and amount_pennies > 0 and status <> 'refunded'`
        : rule.unless === "current" ? sql` and email not in (select lower(trim(h.email)) from members h where h.id = ${memberId})` : sql``;
      const here = !except ? sql``
        : ref === "event_people.member_id" ? sql` and event_id <> ${except.eventId}`
        : ref === "mailchimp_former_addresses.member_id" ? sql` and created_at not in (select a.created_at from audit_log a where a.subject_id = ${memberId} and a.actor_id = ${except.actorId} and a.action = 'member.email_changed' and a.detail->>'eventId' = ${except.eventId})`
        : sql``;
      const rows = await ex.execute(sql`select 1 from ${sql.raw(`"${table}"`)} where ${sql.raw(`"${column}"`)} = ${memberId}${unless}${here} limit 1`);
      return rows.length > 0 ? rule.label : null;
    }),
  );
  return found.find((f): f is string => f !== null) ?? null;
}

type MergePlan = { keep: Person; merge: Person };

/**
 * May `actor` merge `mergeId` into `body.keep_id`, as asked? People at Edit,
 * as the Duplicates screen. Then two different records on file that the
 * Duplicates screen lists as a pair, neither with staff access.
 *
 * 🛑 A KEY MERGES AWAY ONLY A RECORD NOBODY USES: never signed
 * in, no paid payment, no membership beyond pending. The kept record keeps its
 * own address, so merging a used record into one a key controls would hand
 * over that person's account; with the merged-away record unused, nothing of
 * value moves. Two used records are merged on the Duplicates screen, signed in.
 */
export async function assertMerge(actor: Actor, mergeId: string, body: Record<string, unknown>): Promise<MergePlan> {
  assertSection(actor, "people", "write");
  const keepId = typeof body.keep_id === "string" ? body.keep_id : "";
  if (!UUID_RE.test(keepId) || !UUID_RE.test(mergeId)) throw new ServiceError("not_found", "No such person.");
  if (keepId === mergeId) throw new ServiceError("invalid", "Choose two different records to merge.");
  await countRead(actor, [keepId, mergeId]);
  const [keep, merge] = await Promise.all([personOf(keepId), personOf(mergeId)]);
  if (!keep || !merge) throw new ServiceError("not_found", "One of the records doesn't exist (or is already merged).");
  const onScreen = `Two used records are merged on the Duplicates screen, signed in: ${DUPLICATES()}`;
  if (keep.staff.length > 0 || merge.staff.length > 0) throw new ServiceError("forbidden", `A key can't merge a record with staff access. ${onScreen}`);
  const { findDuplicateGroups } = await import("./member-merge.js");
  const paired = (await findDuplicateGroups(actor)).some((g) => g.members.some((m) => m.id === keepId) && g.members.some((m) => m.id === mergeId));
  if (!paired) throw new ServiceError("invalid", `Harbour doesn't list these two records as possible duplicates (duplicate_groups). Merge them on the Duplicates screen, signed in: ${DUPLICATES()}`);
  const used = await recordUse(mergeId);
  if (used) throw new ServiceError("forbidden", `The record to merge away ${used}. A key merges away only a record nobody uses. ${onScreen}`);
  return { keep, merge };
}

/** Merge them, as the owner allowed: the Duplicates screen's own merge. */
export async function mergeForKey(actor: Actor, mergeId: string, body: Record<string, unknown>): Promise<{ keep: Person; merge: Person }> {
  const plan = await assertMerge(actor, mergeId, body);
  const { mergeMembers } = await import("./member-merge.js");
  await mergeMembers(actor, plan.keep.id, plan.merge.id);
  return { keep: plan.keep, merge: plan.merge };
}

// ── Archiving or reinstating a record ────────────────────────────────────────

export const FILING_ACTIONS = ["archive", "reinstate"] as const;
export type FilingAction = (typeof FILING_ACTIONS)[number];
const isFilingAction = (v: unknown): v is FilingAction => typeof v === "string" && (FILING_ACTIONS as readonly string[]).includes(v);

/**
 * May `actor` archive or reinstate this person, as asked? People at Edit, as
 * the record's Archive and Reinstate. Then a record on file with no staff
 * access; to archive, not archived already and holding no live membership or
 * join in flight; to reinstate, archived.
 */
export async function assertFiling(actor: Actor, memberId: string, body: Record<string, unknown>): Promise<{ person: Person; action: FilingAction }> {
  assertSection(actor, "people", "write");
  const action = body.action;
  if (!isFilingAction(action)) throw new ServiceError("invalid", 'Say what to do: "archive" or "reinstate".');
  if (!UUID_RE.test(memberId)) throw new ServiceError("not_found", "No such person.");
  await countRead(actor, [memberId]);
  const person = await personOf(memberId);
  if (!person) throw new ServiceError("not_found", "No such person.");
  if (person.staff.length > 0) throw new ServiceError("forbidden", `A key can't archive a record with staff access. Open them in Harbour: ${personInHarbour(memberId)}`);
  if (action === "archive") {
    if (person.filingState === "archived") throw new ServiceError("invalid", "Their record is archived already.");
    if (await holdsLive(memberId, true)) throw new ServiceError("invalid", "This person still has an active membership. Cancel it or wait for it to lapse, then archive.");
  } else if (person.filingState !== "archived") {
    throw new ServiceError("invalid", "Their record isn't archived.");
  }
  return { person, action };
}

/** Archive or reinstate, as the owner allowed: the record's own buttons. */
export async function filingForKey(actor: Actor, memberId: string, body: Record<string, unknown>): Promise<{ person: Person; action: FilingAction }> {
  const plan = await assertFiling(actor, memberId, body);
  const { archiveMember, reinstateMember } = await import("./member-archive.js");
  const r = plan.action === "archive" ? await archiveMember(actor, memberId) : await reinstateMember(actor, memberId);
  if (!r.ok && r.reason === "still_a_member") throw new ServiceError("invalid", "This person still has an active membership. Cancel it or wait for it to lapse, then archive.");
  if (!r.ok) throw new ServiceError("not_found", "No such person.");
  return plan;
}
