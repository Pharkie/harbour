import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, ne } from "drizzle-orm";
import { db } from "../db/client.js";
import { ticketAttended } from "../lib/event-attendance.js";
import { UUID_RE } from "../lib/ids.js";
import {
  accreditationAdminItems,
  accreditationSubmissions,
  cpdEntries,
  eventTickets,
  events,
  members,
  reaccreditationSummaryYears,
  supervisionArrangements,
} from "../db/schema/index.js";
import { type Actor } from "./authz.js";
import { canSeeUkcpRenewals } from "./settings.js";
import { isCurrentMember } from "./membership-check.js";
import { cleanActivityTypes, isHeldRenewal, renewalKindFor, summaryYearsOf, type RenewalKind } from "../lib/reaccreditation.js";
import { deleteObject } from "./storage.js";
import { isStartableRegistrationYear, roundYearDays, submittableRegistrationYear, type UkcpRound } from "../lib/registration-cycle.js";
import { type AccreditationView, ACTIVITY, buildView, type SubmissionRow } from "./accreditation-view.js";
import { zoomConnectedCol } from "./event-attendance-sql.js";

// The member's own renewal: their register facts, starting, reading, editing
// and deleting it, its CPD lines and five-year summary years, and the
// corrections that follow the register.

/** The [start, end) instants of the round year ending in `year`: from 1 Jun
 *  (or 1 Oct) of the year before, up to 1 Jun (or 1 Oct) of `year`. */
function cycleRange(year: number, round: UkcpRound): { start: Date; end: Date } {
  const { first, opens } = roundYearDays(year, round);
  return { start: new Date(`${first}T00:00:00Z`), end: new Date(`${opens}T00:00:00Z`) };
}

// ── Member self-service ──────────────────────────────────────────────────────
// The other half of the renewal: a signed-in member fills in *their own*
// submission and sends it for review. Authorization here is ownership (the row's
// memberId must equal actor.id), NOT the staff gate — mirrors services/account.ts.
// A member can only edit while the submission is open to them: a fresh `draft`,
// or one the officer `queried` (sent back for more). Once `submitted` (or
// decided) it's locked until the officer reopens it with a query.

export const MEMBER_EDITABLE = ["draft", "queried"];

/** Round to one decimal; negatives and non-finite become 0. */
export const clampHours = (n: unknown): number => {
  const v = typeof n === "number" ? n : Number(n);
  return Number.isFinite(v) && v > 0 ? Math.round(v * 10) / 10 : 0;
};

/** Load a submission *owned by the actor*. Returns null for a non-owner, a bad
 *  id, or a signed-out actor — callers treat null as "not found / not yours". */
export async function loadOwnSubmission(actor: Actor, submissionId: string): Promise<SubmissionRow | null> {
  if (!actor?.id || !UUID_RE.test(submissionId)) return null;
  const [sub] = await db.select().from(accreditationSubmissions).where(eq(accreditationSubmissions.id, submissionId)).limit(1);
  if (!sub || sub.memberId !== actor.id) return null;
  return sub;
}

/**
 * May this person renew their Society-administered UKCP registration?
 *
 * TWO conditions. `ukcp_registered` is the staff-managed flag saying the Society
 * administers this person's registration, and renewal also requires a current
 * membership: the Society administers registrations only for its members, and
 * a lapsed member whose flag nobody cleared must not be charged the fee.
 *
 * 🛑 THE OPPOSITE RULE APPLIES NEXT DOOR, and the pair is not derivable: see
 * the ExCo comp in services/events.ts, where a benefit follows a committee seat
 * regardless of membership. A registration the Society administers follows
 * membership; a perk for serving on the committee follows the service.
 *
 * Named for renewing, not for being registered: it answers "no" for somebody
 * who IS UKCP-registered but is not a member.
 *
 * This gates STARTING and EDITING, never READING: a former registrant keeps
 * read-only access to past cycles, which account/accreditation.astro arranges
 * and which this must not take away.
 */
export async function canRenewOwnUkcpRegistration(actor: Actor): Promise<boolean> {
  if (!actor?.id) return false;
  // The UKCP renewals switch (lib/ukcp-renewals.ts): off, or testers only and
  // not one of them, and nobody renews, which takes the account card with it.
  if (!(await canSeeUkcpRenewals(actor))) return false;
  const [m] = await db.select({ ukcp: members.ukcpRegistered }).from(members).where(eq(members.id, actor.id)).limit(1);
  if (!m?.ukcp) return false;
  return isCurrentMember(actor);
}

/** Pre-fill the cycle's CPD from the member's attended Society events: insert one CPD
 *  line per attended, CPD-valued event in the cycle that isn't already linked.
 *  Idempotent (keyed on event_id) and only tops up an editable submission, so
 *  re-opening never duplicates and a submitted record is never mutated. */
async function materialiseEventCpd(sub: SubmissionRow, now: Date = new Date()): Promise<void> {
  if (!MEMBER_EDITABLE.includes(sub.status)) return;
  const { start, end } = cycleRange(sub.year, sub.round);
  const rows = await db
    .select({
      eventId: events.id,
      title: events.title,
      startsAt: events.startsAt,
      endsAt: events.endsAt,
      zoomConnected: zoomConnectedCol(),
      cpdType: events.cpdActivityType,
      cpdHours: events.cpdHours,
      attended: eventTickets.attended,
      attendedAt: eventTickets.attendedAt,
      cancelledAt: eventTickets.cancelledAt,
    })
    .from(eventTickets)
    .innerJoin(events, eq(events.id, eventTickets.eventId))
    .where(and(eq(eventTickets.memberId, sub.memberId), isNotNull(events.cpdActivityType), gte(events.startsAt, start), lt(events.startsAt, end), isNull(eventTickets.cancelledAt)));
  if (rows.length === 0) return;
  const linked = new Set(
    (await db.select({ eventId: cpdEntries.eventId }).from(cpdEntries).where(and(eq(cpdEntries.submissionId, sub.id), isNotNull(cpdEntries.eventId)))).map((r) => r.eventId),
  );
  const seen = new Set<string>();
  const toInsert: { submissionId: string; activityType: number; eventId: string; activityDate: string; hours: number; description: string }[] = [];
  for (const r of rows) {
    if (r.cpdType == null || !r.cpdHours || r.cpdHours <= 0) continue;
    if (linked.has(r.eventId) || seen.has(r.eventId)) continue; // already credited / duplicate ticket
    // Their own places only, which is every place under their id: a place
    // they booked for somebody else is that person's (lib/event-attendance.ts).
    if (!ticketAttended(r, r, now)) continue;
    seen.add(r.eventId);
    toInsert.push({ submissionId: sub.id, activityType: r.cpdType, eventId: r.eventId, activityDate: r.startsAt.toISOString().slice(0, 10), hours: r.cpdHours, description: r.title });
  }
  if (toInsert.length > 0) await db.insert(cpdEntries).values(toInsert);
}

/** The signed-in member's UKCP round, from the register: June unless the
 *  Registration Officer has set October. It sets which years they renew and
 *  their dates. Self-service: actor.id only. */
export async function getOwnUkcpRound(actor: Actor): Promise<UkcpRound> {
  return (await getOwnUkcpRegister(actor)).round;
}

/** The signed-in member's two register facts, their round and their first
 *  registration date, from which a year with no submission yet is judged
 *  annual or five-year (`renewalKindFor`). Self-service: actor.id only. */
export async function getOwnUkcpRegister(actor: Actor): Promise<{ round: UkcpRound; firstRegistered: string | null }> {
  if (!actor?.id) return { round: "june", firstRegistered: null };
  const [m] = await db.select({ round: members.ukcpRound, firstRegistered: members.ukcpFirstRegistered }).from(members).where(eq(members.id, actor.id)).limit(1);
  return { round: m?.round ?? "june", firstRegistered: m?.firstRegistered ?? null };
}

/**
 * The Registration Officer has corrected a member's round: the submissions the
 * member can still edit (a draft, or one queried back) move to it, so the
 * year's dates, its Society events and its submit date follow. One already filed
 * keeps the round it was filed in. Called by the member record's save.
 */
export async function followRoundCorrection(memberId: string, round: UkcpRound): Promise<void> {
  await db
    .update(accreditationSubmissions)
    .set({ round, updatedAt: new Date() })
    .where(and(eq(accreditationSubmissions.memberId, memberId), inArray(accreditationSubmissions.status, ["draft", "queried"]), ne(accreditationSubmissions.round, round)));
}

/** The signed-in member's submission for a round year (defaults to the year
 *  just finished in their round). Self-service: actor.id only. */
export async function getOwnAccreditation(actor: Actor, year?: number): Promise<AccreditationView | null> {
  if (!actor?.id) return null;
  year ??= submittableRegistrationYear(await getOwnUkcpRound(actor));
  const [sub] = await db
    .select()
    .from(accreditationSubmissions)
    .where(and(eq(accreditationSubmissions.memberId, actor.id), eq(accreditationSubmissions.year, year)))
    .limit(1);
  if (!sub) return null;
  await materialiseEventCpd(sub); // pre-fill Society-event CPD for the cycle (idempotent)
  const view = await buildView(sub);
  // The member sees only officer additions shared with them — never private notes.
  // And not which member record confirmed their supervision: that link is for
  // the officer's audit, and it names another member's record.
  return { ...view, adminItems: view.adminItems.filter((i) => i.visibleToMember), supervision: view.supervision.map((s) => ({ ...s, confirmedBy: null })) };
}

/** Prior years' submissions (id, year, its round, its kind, status) for the
 *  member's history strip and account card. */
export async function listOwnAccreditationYears(
  actor: Actor,
): Promise<{ id: string; year: number; round: UkcpRound; kind: RenewalKind; status: string; feePennies: number; feePaid: boolean }[]> {
  if (!actor?.id) return [];
  const rows = await db
    .select({
      id: accreditationSubmissions.id,
      year: accreditationSubmissions.year,
      round: accreditationSubmissions.round,
      kind: accreditationSubmissions.kind,
      status: accreditationSubmissions.status,
      feePennies: accreditationSubmissions.feeAmountPennies,
      feePaid: accreditationSubmissions.feePaid,
    })
    .from(accreditationSubmissions)
    .where(eq(accreditationSubmissions.memberId, actor.id))
    .orderBy(desc(accreditationSubmissions.year));
  return rows;
}

/** Start (or return the existing) draft for a round year, in the member's own
 *  round. Idempotent — the member+year unique index means a second start just
 *  returns the current view. */
export async function startOwnAccreditation(actor: Actor, year?: number): Promise<AccreditationView | null> {
  if (!actor?.id) return null;
  const round = await getOwnUkcpRound(actor);
  year ??= submittableRegistrationYear(round);
  const existing = await getOwnAccreditation(actor, year);
  if (existing) return existing;
  // Only UKCP registrants renew — refuse to create a submission otherwise (the UI
  // gates too, but this stops a hand-crafted POST from a non-registrant).
  if (!(await canRenewOwnUkcpRegistration(actor))) return null;
  // And only for a year it makes sense to renew — the finished year or the one
  // in progress, in their round. The `year` here comes off a form field, so the
  // page hiding the button is not the control; this is.
  if (!isStartableRegistrationYear(year, round)) return null;
  // The kind follows the member's five-year years. The fee comes from its
  // setting and is snapshotted onto the submission, so a later fee change
  // doesn't move the goalposts for someone mid-cycle. The round is copied too,
  // so the year keeps its dates once it is filed.
  const [m] = await db.select({ firstRegistered: members.ukcpFirstRegistered }).from(members).where(eq(members.id, actor.id)).limit(1);
  const kind = renewalKindFor(year, m?.firstRegistered ?? null, round);
  const feeAmountPennies = await feeFor(kind);
  await db.insert(accreditationSubmissions).values({ memberId: actor.id, year, round, kind, feeAmountPennies }).onConflictDoNothing();
  return getOwnAccreditation(actor, year);
}

/** The fee for a kind of submission, from its setting. Throws when the setting
 *  is not configured, rather than charge a stale figure. */
async function feeFor(kind: RenewalKind): Promise<number> {
  const settings = await import("./settings.js");
  return kind === "five_year" ? settings.getUkcpReaccreditationFeePennies() : settings.getUkcpRegistrationFeePennies();
}

/**
 * Each submission the member can still edit (a draft, or one queried back)
 * becomes the kind its year is on the member's register now, and an unpaid one
 * takes that kind's fee. Called when the Registration Officer corrects the
 * first registration date or the round, and when she queries a submission
 * back, so a year filed as an annual that the register now makes a five-year
 * reopens as the five-year. One already filed keeps its kind.
 *
 * A submission that becomes annual drops its five-year parts: an annual row
 * holds none, and the reflection is the member's own writing, not to be kept
 * on a record that no longer asks for it.
 */
export async function followKindCorrection(memberId: string): Promise<void> {
  const [m] = await db.select({ firstRegistered: members.ukcpFirstRegistered }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!m) return;
  const open = await db
    .select()
    .from(accreditationSubmissions)
    .where(and(eq(accreditationSubmissions.memberId, memberId), inArray(accreditationSubmissions.status, ["draft", "queried"])));
  for (const sub of open) {
    const kind = renewalKindFor(sub.year, m.firstRegistered, sub.round);
    if (kind === sub.kind) continue;
    const set: Partial<typeof accreditationSubmissions.$inferInsert> = { kind, updatedAt: new Date() };
    if (!sub.feePaid) set.feeAmountPennies = await feeFor(kind);
    if (kind === "annual") Object.assign(set, { insuranceCoversOnline: null, reflection: null, reflectionKey: null, reflectionName: null, reflectionMime: null });
    await db.transaction(async (tx) => {
      await tx.update(accreditationSubmissions).set(set).where(eq(accreditationSubmissions.id, sub.id));
      if (kind === "annual") await tx.delete(reaccreditationSummaryYears).where(eq(reaccreditationSummaryYears.submissionId, sub.id));
    });
    if (kind === "annual" && sub.reflectionKey) await deleteObject(sub.reflectionKey, { everywhere: true }).catch(() => undefined);
  }
}

/**
 * Delete a member's own DRAFT renewal, and everything hanging off it.
 *
 * It is the member's own data: an abandoned draft can hold insurance details,
 * client hours, uploaded certificates and four fitness-to-practise answers, two
 * of them about criminal offences and disciplinary findings. Being able to take
 * it back is data minimisation, and a draft started on the wrong year needs no
 * hand edit of the database.
 *
 * DRAFT ONLY, and deliberately narrow:
 *  · `queried` is excluded even though the member can edit it — the officer has
 *    made a decision on it and `accreditation_reviews` records that. Deleting it
 *    would destroy their audit trail, not the member's own work.
 *  · a paid fee blocks it. A fee paid against a submission that no longer exists
 *    is a reconciliation problem for the office, so that one goes through them.
 *
 * The child rows cascade in the database. The FILES do not: insurance evidence,
 * every CPD entry's evidence, every supervisor's written confirmation, an
 * uploaded reflection and any file the Registration Officer attached live in
 * object storage, and dropping the row without them would leave certificates
 * behind for a record that no longer exists — the opposite of the point.
 */
export async function deleteOwnAccreditation(
  actor: Actor,
  submissionId: string,
): Promise<{ ok: true } | { ok: false; reason: "not_found" | "not_draft" | "fee_paid" }> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub) return { ok: false, reason: "not_found" };
  if (sub.status !== "draft") return { ok: false, reason: "not_draft" };
  if (sub.feePaid) return { ok: false, reason: "fee_paid" };

  // Gather every stored file before the cascade takes the rows that name them.
  const cpdKeys = await db.select({ key: cpdEntries.evidenceKey }).from(cpdEntries).where(eq(cpdEntries.submissionId, sub.id));
  const supKeys = await db
    .select({ key: supervisionArrangements.confirmationKey })
    .from(supervisionArrangements)
    .where(eq(supervisionArrangements.submissionId, sub.id));
  const officerKeys = await db
    .select({ key: accreditationAdminItems.fileKey })
    .from(accreditationAdminItems)
    .where(eq(accreditationAdminItems.submissionId, sub.id));
  const keys = [sub.insuranceEvidenceKey, sub.reflectionKey, ...[...cpdKeys, ...supKeys, ...officerKeys].map((r) => r.key)].filter((k): k is string => Boolean(k));

  await db.delete(accreditationSubmissions).where(eq(accreditationSubmissions.id, sub.id));
  // After the row is gone, so a storage hiccup can't leave the record half-deleted
  // and undeletable. An orphaned file is recoverable; a stuck record is not.
  await Promise.all(keys.map((k) => deleteObject(k, { everywhere: true }).catch(() => undefined)));
  return { ok: true };
}

export type AccreditationPatch = {
  ukcpOtherColleges?: string | null;
  insuranceProvider?: string | null;
  insurancePolicyNo?: string | null;
  insuranceExpiry?: string | null;
  insuranceEvidence?: boolean;
  privateClientHours?: number;
  privateSupervisionProvidedHours?: number;
  privateSupervisionPeerHours?: number;
  institutionName?: string | null;
  institutionRole?: string | null;
  institutionalClientHours?: number;
  declComplaints?: boolean | null;
  declComplaintsDetail?: string | null;
  declDisciplined?: boolean | null;
  declDisciplinedDetail?: string | null;
  declCriminal?: boolean | null;
  declCriminalDetail?: string | null;
  declSuspended?: boolean | null;
  declSuspendedDetail?: string | null;
  /** Five-year only, ignored on an annual renewal. */
  insuranceCoversOnline?: boolean | null;
  /** Five-year only, ignored on an annual renewal. Blank clears it. An
   *  uploaded reflection is left as it is, and stands in for the text while
   *  it is there. */
  reflection?: string | null;
};

/** Patch the form fields (insurance / hours / declarations, and a five-year's
 *  online cover and reflection) on the member's own open submission. No-op
 *  (returns null) if it isn't theirs or isn't editable. */
export async function updateOwnAccreditation(actor: Actor, submissionId: string, patch: AccreditationPatch): Promise<AccreditationView | null> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status)) return null;
  const { insuranceCoversOnline, reflection, ...annual } = patch;
  // Drop undefined keys so we only write the section the caller supplied.
  const set: Record<string, unknown> = { updatedAt: new Date() };
  for (const [k, v] of Object.entries(annual)) if (v !== undefined) set[k] = v;
  // An annual row holds no five-year parts.
  if (sub.kind === "five_year") {
    if (insuranceCoversOnline !== undefined) set.insuranceCoversOnline = insuranceCoversOnline;
    if (reflection !== undefined) set.reflection = reflection?.trim() || null;
  }
  await db.update(accreditationSubmissions).set(set).where(eq(accreditationSubmissions.id, sub.id));
  return getOwnAccreditation(actor, sub.year);
}

/**
 * Enter (or replace) the summary row for one of a five-year
 * re-accreditation's four summary years, on the member's own open
 * submission: hours by category and the activity types, no evidence. Only for
 * a year Harbour holds no renewal of theirs for; one it holds is computed
 * from that renewal. Null when not allowed.
 */
export async function setOwnSummaryYear(
  actor: Actor,
  submissionId: string,
  year: number,
  input: { categoryAHours: number; categoryBHours: number; activityTypes: readonly unknown[] },
): Promise<AccreditationView | null> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status) || sub.kind !== "five_year" || !summaryYearsOf(sub.year).includes(year)) return null;
  const [held] = await db
    .select({ status: accreditationSubmissions.status })
    .from(accreditationSubmissions)
    .where(and(eq(accreditationSubmissions.memberId, sub.memberId), eq(accreditationSubmissions.year, year)))
    .limit(1);
  if (held && isHeldRenewal(held.status)) return null;
  const values = { categoryAHours: clampHours(input.categoryAHours), categoryBHours: clampHours(input.categoryBHours), activityTypes: cleanActivityTypes(input.activityTypes) };
  await db
    .insert(reaccreditationSummaryYears)
    .values({ submissionId: sub.id, year, ...values })
    .onConflictDoUpdate({ target: [reaccreditationSummaryYears.submissionId, reaccreditationSummaryYears.year], set: { ...values, updatedAt: new Date() } });
  return getOwnAccreditation(actor, sub.year);
}

/** Remove a summary row the member entered, on their own open submission. */
export async function removeOwnSummaryYear(actor: Actor, submissionId: string, year: number): Promise<AccreditationView | null> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status) || sub.kind !== "five_year") return null;
  await db.delete(reaccreditationSummaryYears).where(and(eq(reaccreditationSummaryYears.submissionId, sub.id), eq(reaccreditationSummaryYears.year, year)));
  return getOwnAccreditation(actor, sub.year);
}

/** Add one CPD line to the member's own open submission. Returns the new entry's
 *  id so the caller can attach evidence in the same step (or null if not allowed). */
export async function addOwnCpdEntry(
  actor: Actor,
  submissionId: string,
  input: { activityType: number; activityDate?: string | null; hours: number; description: string | null; evidence: string | null },
): Promise<{ entryId: string } | null> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status)) return null;
  if (!ACTIVITY.has(input.activityType)) return null;
  const [created] = await db.insert(cpdEntries).values({
    submissionId: sub.id,
    activityType: input.activityType,
    activityDate: input.activityDate?.trim() || null,
    hours: clampHours(input.hours),
    description: input.description?.trim() || null,
    evidence: input.evidence?.trim() || null,
  }).returning({ id: cpdEntries.id });
  return { entryId: created!.id };
}

/** Remove one CPD line (must belong to the member's own open submission). */
export async function deleteOwnCpdEntry(actor: Actor, submissionId: string, entryId: string): Promise<AccreditationView | null> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status) || !UUID_RE.test(entryId)) return null;
  // Event-sourced lines are non-removable (the Society credited them); guard on
  // event_id IS NULL so they can't be deleted even by a hand-crafted POST.
  const [entry] = await db.select({ key: cpdEntries.evidenceKey, eventId: cpdEntries.eventId }).from(cpdEntries).where(and(eq(cpdEntries.id, entryId), eq(cpdEntries.submissionId, sub.id))).limit(1);
  if (entry?.eventId) return getOwnAccreditation(actor, sub.year); // no-op for event-sourced
  if (entry?.key) await deleteObject(entry.key, { everywhere: true });
  await db.delete(cpdEntries).where(and(eq(cpdEntries.id, entryId), eq(cpdEntries.submissionId, sub.id), isNull(cpdEntries.eventId)));
  return getOwnAccreditation(actor, sub.year);
}
