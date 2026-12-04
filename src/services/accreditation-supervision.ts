import { randomBytes } from "node:crypto";
import { and, desc, eq, gte, isNotNull, isNull, or, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { UUID_RE } from "../lib/ids.js";
import { nameOf } from "../lib/member-name.js";
import { accreditationSubmissions, members, supervisionArrangements } from "../db/schema/index.js";
import { assertCan, isSelf, type Actor } from "./authz.js";
import { can } from "../lib/capabilities.js";
import { isEmailConfigured } from "./email.js";
import { deleteObject, putObject } from "./storage.js";
import { periodLabel } from "../lib/registration-cycle.js";
import { type AccreditationView, FREQUENCY_LABEL, SETTING_LABEL, type SupervisionConfirmationGiven } from "./accreditation-view.js";
import { clampHours, getOwnAccreditation, loadOwnSubmission, MEMBER_EDITABLE } from "./accreditation-member.js";
import { EVIDENCE_EXT, type EvidenceUploadResult, MAX_CPD_EVIDENCE_BYTES } from "./accreditation-files.js";

// Supervision arrangements and their confirmation: the emailed
// single-use link, the supervisor's token-gated page, the written
// confirmation a member uploads, and the confirmations a member gave.

// Supervisor confirmation links expire 30 days after they're issued.
const TOKEN_TTL = 30 * 86_400_000;

const normEmail = (e: string): string => e.trim().toLowerCase();

/**
 * Which member, if any, confirmed from the emailed link. The link went to
 * `sentTo`, so following it proves the confirmer holds that inbox; the typed
 * address alone proves nothing, which is why a request that was never emailed
 * (`sentTo` null) links nobody. The typed address must still say the same thing
 * (the member may have changed it since the email went), and the address must
 * be exactly ONE member's current email, ignoring case.
 */
async function memberForConfirmingAddress(sentTo: string | null, typed: string | null): Promise<string | null> {
  if (!sentTo || !typed || normEmail(sentTo) !== normEmail(typed)) return null;
  const hits = await db
    .select({ id: members.id })
    .from(members)
    .where(sql`lower(trim(${members.email})) = ${normEmail(sentTo)}`)
    .limit(2);
  return hits.length === 1 ? hits[0]!.id : null;
}

/**
 * Mint a fresh single-use confirmation token for one supervision arrangement and
 * (when email is live + an address + a base URL are present) email the supervisor
 * the link. Shared by the admin's per-arrangement request and the member's
 * submit-time auto-send. Returns the link + whether an email went out.
 *
 * A fresh request un-confirms the arrangement, so any member link from an
 * earlier confirmation goes with it; the address is recorded only once the
 * email has actually gone.
 */
async function issueSupervisorConfirmation(
  row: { id: string; supervisorName: string; supervisorEmail: string | null },
  baseUrl?: string,
): Promise<{ token: string; path: string; emailed: boolean }> {
  const token = randomBytes(18).toString("base64url");
  const tokenExpiresAt = new Date(Date.now() + TOKEN_TTL);
  await db
    .update(supervisionArrangements)
    .set({ confirmationToken: token, tokenExpiresAt, confirmedAt: null, confirmationSentTo: null, confirmedByMemberId: null, confirmedByLinkedAt: null, updatedAt: new Date() })
    .where(eq(supervisionArrangements.id, row.id));
  const path = `/confirm-supervision/${token}`;
  let emailed = false;
  if (baseUrl && isEmailConfigured() && row.supervisorEmail) {
    // The member who listed them, named as the confirmation page names them:
    // the arrangement just updated, so its submission and member are there.
    const [who] = await db
      .select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName })
      .from(supervisionArrangements)
      .innerJoin(accreditationSubmissions, eq(accreditationSubmissions.id, supervisionArrangements.submissionId))
      .innerJoin(members, eq(members.id, accreditationSubmissions.memberId))
      .where(eq(supervisionArrangements.id, row.id))
      .limit(1);
    const { sendSystemEmail } = await import("./system-emails.js");
    const vars = { supervisor_name: row.supervisorName, member_name: nameOf(who!) };
    const { result } = await sendSystemEmail("supervision-confirm", row.supervisorEmail, { vars, ctaUrl: `${baseUrl}${path}` });
    emailed = result.ok;
    if (emailed) {
      await db
        .update(supervisionArrangements)
        .set({ confirmationSentTo: row.supervisorEmail.trim() })
        .where(and(eq(supervisionArrangements.id, row.id), eq(supervisionArrangements.confirmationToken, token)));
    }
  }
  return { token, path, emailed };
}

/**
 * Issue (or re-issue) a single-use confirmation token for one **supervision
 * arrangement**: each supervisor confirms their own block. The Registration
 * Officer's "Email for approval". The UKCP file, edit.
 *
 * 🛑 THE LINK COMES BACK ONLY WHEN IT WAS NOT EMAILED. A working link on the
 * officer's screen for a request sent to a supervisor's inbox would let the
 * officer confirm on the supervisor's behalf, recorded as that member's own
 * sign-off. So the officer sees a link only when Harbour could not send it, and
 * why: no address on file (`no_address`), or the send did not go (`not_sent`).
 * A confirmation made through that link links nobody, because nothing went to
 * an inbox (`confirmationSentTo` stays null; see memberForConfirmingAddress).
 */
export async function requestSupervisorConfirmation(
  actor: Actor,
  arrangementId: string,
  opts: { baseUrl?: string } = {},
): Promise<{ emailed: true } | { emailed: false; reason: "no_address" | "not_sent"; path?: string } | null> {
  assertCan(actor, "person.ukcp-file", "edit");
  if (!UUID_RE.test(arrangementId)) return null;
  const [row] = await db
    .select({ id: supervisionArrangements.id, supervisorName: supervisionArrangements.supervisorName, supervisorEmail: supervisionArrangements.supervisorEmail })
    .from(supervisionArrangements)
    .where(eq(supervisionArrangements.id, arrangementId))
    .limit(1);
  if (!row) return null;
  const { path, emailed } = await issueSupervisorConfirmation(row, opts.baseUrl);
  const [sub] = await db
    .select({ memberId: accreditationSubmissions.memberId, submissionId: accreditationSubmissions.id })
    .from(supervisionArrangements)
    .innerJoin(accreditationSubmissions, eq(accreditationSubmissions.id, supervisionArrangements.submissionId))
    .where(eq(supervisionArrangements.id, arrangementId))
    .limit(1);
  const { recordAudit } = await import("./audit.js");
  if (sub) await recordAudit({ actor, action: "accreditation.supervisor_asked", subjectId: sub.memberId, detail: { renewalId: sub.submissionId, arrangementId, emailed: emailed ? "yes" : "no" } });
  if (emailed) return { emailed: true };
  const reason = row.supervisorEmail?.trim() ? "not_sent" : "no_address";
  return { emailed: false, reason, path };
}

export type SupervisorClaim = {
  memberName: string;
  periodLabel: string;
  supervisorName: string;
  settingLabel: string;
  fromDate: string | null;
  toDate: string | null;
  totalHours: number;
  frequencyLabel: string;
};

/** The block of supervision a supervisor is asked to confirm — token-gated (no login). */
export async function getClaimByToken(token: string): Promise<SupervisorClaim | null> {
  if (!token) return null;
  const [row] = await db
    .select({
      supervisorName: supervisionArrangements.supervisorName,
      setting: supervisionArrangements.setting,
      fromDate: supervisionArrangements.fromDate,
      toDate: supervisionArrangements.toDate,
      totalHours: supervisionArrangements.totalHours,
      frequency: supervisionArrangements.frequency,
      tokenExpiresAt: supervisionArrangements.tokenExpiresAt,
      year: accreditationSubmissions.year,
      round: accreditationSubmissions.round,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
    })
    .from(supervisionArrangements)
    .innerJoin(accreditationSubmissions, eq(accreditationSubmissions.id, supervisionArrangements.submissionId))
    .innerJoin(members, eq(members.id, accreditationSubmissions.memberId))
    .where(eq(supervisionArrangements.confirmationToken, token))
    .limit(1);
  if (!row) return null;
  // Token issued but lapsed → treat as not found (the supervisor must be re-sent a link).
  if (row.tokenExpiresAt && row.tokenExpiresAt.getTime() < Date.now()) return null;
  return {
    memberName: nameOf(row),
    periodLabel: periodLabel(row.year, row.round),
    supervisorName: row.supervisorName,
    settingLabel: SETTING_LABEL[row.setting] ?? row.setting,
    fromDate: row.fromDate,
    toDate: row.toDate,
    totalHours: row.totalHours,
    frequencyLabel: FREQUENCY_LABEL[row.frequency] ?? row.frequency,
  };
}

/** The supervisor confirms their arrangement — token-gated. Single use: clears
 *  the token. When the link was emailed to a member's current address, the
 *  confirmation records that member (see memberForConfirmingAddress). */
export async function confirmByToken(token: string): Promise<boolean> {
  if (!token) return false;
  const now = new Date();
  // Only an unexpired (or never-dated) token confirms; expired links are inert.
  const live = and(
    eq(supervisionArrangements.confirmationToken, token),
    or(isNull(supervisionArrangements.tokenExpiresAt), gte(supervisionArrangements.tokenExpiresAt, now)),
  );
  const [row] = await db
    .select({ id: supervisionArrangements.id, sentTo: supervisionArrangements.confirmationSentTo, typed: supervisionArrangements.supervisorEmail })
    .from(supervisionArrangements)
    .where(live)
    .limit(1);
  if (!row) return false;
  const confirmedBy = await memberForConfirmingAddress(row.sentTo, row.typed);
  const rows = await db
    .update(supervisionArrangements)
    .set({
      confirmedAt: now,
      confirmationToken: null,
      tokenExpiresAt: null,
      confirmationSentTo: null,
      confirmedByMemberId: confirmedBy,
      confirmedByLinkedAt: confirmedBy ? now : null,
      updatedAt: now,
    })
    // The token again, so two clicks racing each other confirm once.
    .where(and(eq(supervisionArrangements.id, row.id), live))
    .returning({ id: supervisionArrangements.id });
  return rows.length > 0;
}

/**
 * The supervision confirmations a member has given, newest first: what their
 * own record lists under "Supervision confirmations". Each is one sign-off (the
 * member, the hours and period, the date). The UKCP file, read. Only
 * confirmations that stand and came from the emailed link; one re-requested
 * since, edited since, or replaced by a letter is not theirs any more.
 */
export async function listSupervisionConfirmationsGiven(actor: Actor, memberId: string): Promise<SupervisionConfirmationGiven[]> {
  assertCan(actor, "person.ukcp-file", "read");
  if (!UUID_RE.test(memberId)) return [];
  const rows = await db
    .select({
      arrangementId: supervisionArrangements.id,
      totalHours: supervisionArrangements.totalHours,
      fromDate: supervisionArrangements.fromDate,
      toDate: supervisionArrangements.toDate,
      confirmedAt: supervisionArrangements.confirmedAt,
      year: accreditationSubmissions.year,
      round: accreditationSubmissions.round,
      memberId: members.id,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
    })
    .from(supervisionArrangements)
    .innerJoin(accreditationSubmissions, eq(accreditationSubmissions.id, supervisionArrangements.submissionId))
    .innerJoin(members, eq(members.id, accreditationSubmissions.memberId))
    .where(and(eq(supervisionArrangements.confirmedByMemberId, memberId), isNotNull(supervisionArrangements.confirmedAt), isNull(supervisionArrangements.confirmationKey)))
    .orderBy(desc(supervisionArrangements.confirmedAt));
  return rows.map((r) => ({
    arrangementId: r.arrangementId,
    memberId: r.memberId,
    memberName: nameOf(r),
    year: r.year,
    periodLabel: periodLabel(r.year, r.round),
    totalHours: r.totalHours,
    fromDate: r.fromDate,
    toDate: r.toDate,
    confirmedAt: r.confirmedAt!.toISOString(),
  }));
}

/** Add one supervision arrangement (a supervisor block) to the member's own open
 *  submission. The per-supervisor confirmation link is issued later (officer side). */
export async function addOwnSupervision(
  actor: Actor,
  submissionId: string,
  input: {
    setting: string;
    supervisorName: string;
    supervisorEmail: string | null;
    supervisorPhone: string | null;
    fromDate: string | null;
    toDate: string | null;
    totalHours: number;
    frequency: string;
  },
): Promise<AccreditationView | null> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status)) return null;
  const name = input.supervisorName.trim();
  if (!name) return null;
  const setting = input.setting === "institutional" ? "institutional" : "private";
  const frequency = (["weekly", "fortnightly", "monthly", "other"] as const).includes(input.frequency as never) ? input.frequency : "fortnightly";
  await db.insert(supervisionArrangements).values({
    submissionId: sub.id,
    setting,
    supervisorName: name,
    supervisorEmail: input.supervisorEmail?.trim() || null,
    supervisorPhone: input.supervisorPhone?.trim() || null,
    fromDate: input.fromDate || null,
    toDate: input.toDate || null,
    totalHours: clampHours(input.totalHours),
    frequency: frequency as "weekly" | "fortnightly" | "monthly" | "other",
  });
  return getOwnAccreditation(actor, sub.year);
}

/** Edit one existing supervision arrangement on the member's own open submission.
 *  Updates the descriptive fields in place (the wizard auto-saves these).
 *  Ownership + editable-status gated.
 *
 *  🛑 A CONFIRMATION COVERS WHAT WAS CONFIRMED. Editing the hours, the dates or
 *  the supervisor's email on a confirmed arrangement puts it back to awaiting
 *  confirmation and asks the supervisor again, so a supervisor who signed off
 *  24 hours can never end up listed as having confirmed 240. The letter or the
 *  member link that confirmed the old figures goes with it. The name, phone,
 *  setting and frequency are not part of the claim, and correcting them keeps
 *  the confirmation.
 *
 *  And a request still out follows a changed email: its link went to the old
 *  inbox, so it is replaced by one to the new address (or withdrawn, if the
 *  address was cleared). */
export async function updateOwnSupervision(
  actor: Actor,
  submissionId: string,
  arrangementId: string,
  input: {
    setting: string;
    supervisorName: string;
    supervisorEmail: string | null;
    supervisorPhone: string | null;
    fromDate: string | null;
    toDate: string | null;
    totalHours: number;
    frequency: string;
  },
  opts: { baseUrl?: string } = {},
): Promise<AccreditationView | null> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status) || !UUID_RE.test(arrangementId)) return null;
  const name = input.supervisorName.trim();
  if (!name) return null;
  const [cur] = await db
    .select({
      confirmedAt: supervisionArrangements.confirmedAt,
      confirmationKey: supervisionArrangements.confirmationKey,
      confirmationToken: supervisionArrangements.confirmationToken,
      tokenExpiresAt: supervisionArrangements.tokenExpiresAt,
      supervisorEmail: supervisionArrangements.supervisorEmail,
      fromDate: supervisionArrangements.fromDate,
      toDate: supervisionArrangements.toDate,
      totalHours: supervisionArrangements.totalHours,
    })
    .from(supervisionArrangements)
    .where(and(eq(supervisionArrangements.id, arrangementId), eq(supervisionArrangements.submissionId, sub.id)))
    .limit(1);
  if (!cur) return null;
  const setting = input.setting === "institutional" ? "institutional" : "private";
  const frequency = (["weekly", "fortnightly", "monthly", "other"] as const).includes(input.frequency as never) ? input.frequency : "fortnightly";
  const next = {
    supervisorEmail: input.supervisorEmail?.trim() || null,
    fromDate: input.fromDate || null,
    toDate: input.toDate || null,
    totalHours: clampHours(input.totalHours),
  };
  // Case and spaces are not a different inbox.
  const emailChanged = normEmail(cur.supervisorEmail ?? "") !== normEmail(next.supervisorEmail ?? "");
  const claimChanged = emailChanged || cur.fromDate !== next.fromDate || cur.toDate !== next.toDate || Math.round(cur.totalHours * 10) !== Math.round(next.totalHours * 10); // `real` column: compare at the tenth clampHours keeps
  const requestOut = cur.confirmationToken != null && (cur.tokenExpiresAt == null || cur.tokenExpiresAt.getTime() > Date.now());
  const unconfirm = cur.confirmedAt != null && claimChanged;
  const reask = unconfirm || (requestOut && emailChanged);
  await db
    .update(supervisionArrangements)
    .set({
      setting,
      supervisorName: name,
      supervisorPhone: input.supervisorPhone?.trim() || null,
      ...next,
      frequency: frequency as "weekly" | "fortnightly" | "monthly" | "other",
      // Back to awaiting, with nothing of the old confirmation left to show.
      ...(unconfirm ? { confirmedAt: null, confirmationKey: null, confirmationName: null, confirmationMime: null, confirmedByMemberId: null, confirmedByLinkedAt: null } : {}),
      // The old link is dead either way; a fresh one follows when there is an
      // address to send it to.
      ...(reask ? { confirmationToken: null, tokenExpiresAt: null, confirmationSentTo: null } : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(supervisionArrangements.id, arrangementId), eq(supervisionArrangements.submissionId, sub.id)));
  if (unconfirm && cur.confirmationKey) await deleteObject(cur.confirmationKey, { everywhere: true });
  if (reask && next.supervisorEmail) await issueSupervisorConfirmation({ id: arrangementId, supervisorName: name, supervisorEmail: next.supervisorEmail }, opts.baseUrl);
  return getOwnAccreditation(actor, sub.year);
}

/** Remove one supervision arrangement from the member's own open submission. */
export async function deleteOwnSupervision(actor: Actor, submissionId: string, arrangementId: string): Promise<AccreditationView | null> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status) || !UUID_RE.test(arrangementId)) return null;
  const [row] = await db
    .select({ key: supervisionArrangements.confirmationKey })
    .from(supervisionArrangements)
    .where(and(eq(supervisionArrangements.id, arrangementId), eq(supervisionArrangements.submissionId, sub.id)))
    .limit(1);
  if (row?.key) await deleteObject(row.key, { everywhere: true });
  await db.delete(supervisionArrangements).where(and(eq(supervisionArrangements.id, arrangementId), eq(supervisionArrangements.submissionId, sub.id)));
  return getOwnAccreditation(actor, sub.year);
}

// ── Supervision confirmation (member-driven, pre-submit) ─────────────────────
// Each supervisor must confirm before the member submits. The happy path is the
// tokenised email link (the member sends/chases the request); the fallback is an
// uploaded written confirmation, for supervisors who'd rather not do it by email.

/** Mint a fresh confirmation token for one of the member's own arrangements and
 *  (re)send the supervisor the email link. Ownership-gated. Returns whether an
 *  email actually went out and whether an address was on file. */
export async function requestOwnSupervisorConfirmation(
  actor: Actor,
  submissionId: string,
  arrangementId: string,
  opts: { baseUrl?: string } = {},
): Promise<{ emailed: boolean; hasEmail: boolean } | null> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status) || !UUID_RE.test(arrangementId)) return null;
  const [row] = await db
    .select({ id: supervisionArrangements.id, supervisorName: supervisionArrangements.supervisorName, supervisorEmail: supervisionArrangements.supervisorEmail })
    .from(supervisionArrangements)
    .where(and(eq(supervisionArrangements.id, arrangementId), eq(supervisionArrangements.submissionId, sub.id)))
    .limit(1);
  if (!row) return null;
  const res = await issueSupervisorConfirmation(row, opts.baseUrl);
  return { emailed: res.emailed, hasEmail: Boolean(row.supervisorEmail) };
}

/** Attach (or replace) a written supervisor confirmation the member uploaded on
 *  the supervisor's behalf. This confirms the arrangement (offline path) and
 *  retires any outstanding email token. Ownership + editable-status gated. */
export async function uploadOwnSupervisionConfirmation(actor: Actor, submissionId: string, arrangementId: string, bytes: Uint8Array, mime: string, filename: string): Promise<EvidenceUploadResult> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status) || !UUID_RE.test(arrangementId)) return { ok: false, reason: "not_found" };
  const ext = EVIDENCE_EXT[mime];
  if (!ext) return { ok: false, reason: "bad_type" };
  if (bytes.length === 0 || bytes.length > MAX_CPD_EVIDENCE_BYTES) return { ok: false, reason: "too_big" };
  const [row] = await db
    .select({ key: supervisionArrangements.confirmationKey })
    .from(supervisionArrangements)
    .where(and(eq(supervisionArrangements.id, arrangementId), eq(supervisionArrangements.submissionId, sub.id)))
    .limit(1);
  if (!row) return { ok: false, reason: "not_found" };
  const key = `supervision-confirmation/${arrangementId}.${ext}`;
  if (!(await putObject(key, bytes, mime))) return { ok: false, reason: "storage" };
  if (row.key && row.key !== key) await deleteObject(row.key, { everywhere: true });
  await db
    .update(supervisionArrangements)
    // A letter replaces whatever confirmed it before, so a member link from an
    // emailed confirmation goes: the letter is now the evidence, and it names nobody.
    .set({ confirmationKey: key, confirmationName: filename.slice(0, 200), confirmationMime: mime, confirmedAt: new Date(), confirmationToken: null, tokenExpiresAt: null, confirmationSentTo: null, confirmedByMemberId: null, confirmedByLinkedAt: null, updatedAt: new Date() })
    .where(eq(supervisionArrangements.id, arrangementId));
  return { ok: true };
}

/** Remove an uploaded written confirmation, reverting the arrangement to awaiting
 *  confirmation. No-op (returns false) for an arrangement confirmed by email reply
 *  (no uploaded file). Ownership + editable-status gated. */
export async function removeOwnSupervisionConfirmation(actor: Actor, submissionId: string, arrangementId: string): Promise<boolean> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status) || !UUID_RE.test(arrangementId)) return false;
  const [row] = await db
    .select({ key: supervisionArrangements.confirmationKey })
    .from(supervisionArrangements)
    .where(and(eq(supervisionArrangements.id, arrangementId), eq(supervisionArrangements.submissionId, sub.id)))
    .limit(1);
  if (!row?.key) return false;
  await deleteObject(row.key, { everywhere: true });
  await db
    .update(supervisionArrangements)
    .set({ confirmationKey: null, confirmationName: null, confirmationMime: null, confirmedAt: null, updatedAt: new Date() })
    .where(eq(supervisionArrangements.id, arrangementId));
  return true;
}

/** Supervisor-confirmation-letter metadata for the serving route. Gated: the
 *  owning member or staff (the Registration Officer). Null if missing/forbidden. */
export async function getSupervisionConfirmationFile(actor: Actor, arrangementId: string): Promise<{ key: string; mime: string; name: string; memberId: string } | null> {
  if (!actor?.id || !UUID_RE.test(arrangementId)) return null;
  const [row] = await db
    .select({ key: supervisionArrangements.confirmationKey, mime: supervisionArrangements.confirmationMime, name: supervisionArrangements.confirmationName, memberId: accreditationSubmissions.memberId })
    .from(supervisionArrangements)
    .innerJoin(accreditationSubmissions, eq(accreditationSubmissions.id, supervisionArrangements.submissionId))
    .where(eq(supervisionArrangements.id, arrangementId))
    .limit(1);
  if (!row?.key) return null;
  if (!isSelf(actor, row.memberId) && !can(actor, "person.ukcp-file", "read")) return null;
  return { key: row.key, mime: row.mime ?? "application/octet-stream", name: row.name ?? "supervision-confirmation", memberId: row.memberId };
}
