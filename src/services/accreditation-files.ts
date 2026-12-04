import { and, eq } from "drizzle-orm";
import { db } from "../db/client.js";
import { UUID_RE } from "../lib/ids.js";
import { accreditationSubmissions, cpdEntries } from "../db/schema/index.js";
import { isSelf, type Actor } from "./authz.js";
import { can } from "../lib/capabilities.js";
import { bytesMatchMime } from "../lib/file-signatures.js";
import { REFLECTION_FILE_TYPES } from "../lib/reaccreditation.js";
import { deleteObject, putObject } from "./storage.js";
import { loadOwnSubmission, MEMBER_EDITABLE } from "./accreditation-member.js";

// The files on a renewal the member uploads: CPD evidence, the insurance
// certificate and the five-year reflection.

// CPD evidence files — certificates / attendance records / receipts. PDFs +
// images, stored at cpd-evidence/<entryId>.<ext>. The docs require ≥25 evidenced
// hours, so attaching a file is part of completing the renewal.
export const CPD_EVIDENCE_TYPES = ["application/pdf", "image/jpeg", "image/png", "image/webp"];
export const MAX_CPD_EVIDENCE_BYTES = 10 * 1024 * 1024;
export const EVIDENCE_EXT: Record<string, string> = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

export type EvidenceUploadResult = { ok: true } | { ok: false; reason: "not_found" | "bad_type" | "too_big" | "storage" };

/** The four uploads on the renewal form, as the `error=` flag each one's
 *  redirect carries back to /account/accreditation. */
export type RenewalUpload = "evidence" | "insurance-cert" | "supervision-cert" | "reflection";

const UPLOAD_NOT_FOUND: Record<RenewalUpload, string> = {
  evidence: "That CPD entry could not be found.",
  "insurance-cert": "That submission could not be found.",
  "supervision-cert": "That arrangement could not be found.",
  reflection: "That submission could not be found.",
};
const UPLOAD_FAILED: Record<RenewalUpload, string> = {
  evidence: "Couldn't attach that file.",
  "insurance-cert": "Couldn't attach the certificate.",
  "supervision-cert": "Couldn't attach the confirmation.",
  reflection: "Couldn't upload the reflection.",
};

/**
 * What the renewal form says about a refused upload, from the reason CODE its
 * redirect carries (`?error=evidence&reason=too_big`).
 *
 * 🛑 THE ADDRESS CARRIES A CODE, NEVER THE SENTENCE. A page that prints text
 * from its own query string prints whatever the sender of a link put there,
 * in the Society's own alert box. A code this does not know gets the upload's
 * own general line.
 */
export function renewalUploadRefusal(upload: RenewalUpload, reason: string | null): string {
  switch (reason) {
    case "not_found":
      return UPLOAD_NOT_FOUND[upload];
    case "bad_type":
      return upload === "reflection" ? "Use a Word or PDF file." : `Use a PDF or image (${CPD_EVIDENCE_TYPES.join(", ")}).`;
    case "too_big":
      return `File is over ${Math.round(MAX_CPD_EVIDENCE_BYTES / 1024 / 1024)}MB.`;
    case "storage":
      return "Storage write failed. Please try again.";
    default:
      return UPLOAD_FAILED[upload];
  }
}

/** Attach (or replace) an evidence file on one of the member's own CPD entries. */
export async function uploadOwnCpdEvidence(actor: Actor, submissionId: string, entryId: string, bytes: Uint8Array, mime: string, filename: string): Promise<EvidenceUploadResult> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status) || !UUID_RE.test(entryId)) return { ok: false, reason: "not_found" };
  const ext = EVIDENCE_EXT[mime];
  if (!ext) return { ok: false, reason: "bad_type" };
  if (bytes.length === 0 || bytes.length > MAX_CPD_EVIDENCE_BYTES) return { ok: false, reason: "too_big" };
  const [entry] = await db.select({ key: cpdEntries.evidenceKey }).from(cpdEntries).where(and(eq(cpdEntries.id, entryId), eq(cpdEntries.submissionId, sub.id))).limit(1);
  if (!entry) return { ok: false, reason: "not_found" };
  const key = `cpd-evidence/${entryId}.${ext}`;
  if (!(await putObject(key, bytes, mime))) return { ok: false, reason: "storage" };
  if (entry.key && entry.key !== key) await deleteObject(entry.key, { everywhere: true }); // extension changed → drop the old object
  await db.update(cpdEntries).set({ evidenceKey: key, evidenceName: filename.slice(0, 200), evidenceMime: mime }).where(eq(cpdEntries.id, entryId));
  return { ok: true };
}

/** Remove the evidence file from one of the member's own CPD entries. */
export async function removeOwnCpdEvidence(actor: Actor, submissionId: string, entryId: string): Promise<boolean> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status) || !UUID_RE.test(entryId)) return false;
  const [entry] = await db.select({ key: cpdEntries.evidenceKey }).from(cpdEntries).where(and(eq(cpdEntries.id, entryId), eq(cpdEntries.submissionId, sub.id))).limit(1);
  if (!entry?.key) return false;
  await deleteObject(entry.key, { everywhere: true });
  await db.update(cpdEntries).set({ evidenceKey: null, evidenceName: null, evidenceMime: null }).where(eq(cpdEntries.id, entryId));
  return true;
}

/** Evidence-file metadata for the serving route. Gated: the member who owns the
 *  entry, or staff (the Registration Officer reviewing). Null if missing/forbidden. */
export async function getCpdEvidenceFile(actor: Actor, entryId: string): Promise<{ key: string; mime: string; name: string; memberId: string } | null> {
  if (!actor?.id || !UUID_RE.test(entryId)) return null;
  const [row] = await db
    .select({ key: cpdEntries.evidenceKey, mime: cpdEntries.evidenceMime, name: cpdEntries.evidenceName, memberId: accreditationSubmissions.memberId })
    .from(cpdEntries)
    .innerJoin(accreditationSubmissions, eq(accreditationSubmissions.id, cpdEntries.submissionId))
    .where(eq(cpdEntries.id, entryId))
    .limit(1);
  if (!row?.key) return null;
  if (!isSelf(actor, row.memberId) && !can(actor, "person.ukcp-file", "read")) return null;
  return { key: row.key, mime: row.mime ?? "application/octet-stream", name: row.name ?? "evidence", memberId: row.memberId };
}

// ── Insurance certificate (one file per submission) ──────────────────────────
// The professional-indemnity certificate: proof of current cover. Same file
// constraints as CPD evidence; stored at insurance-evidence/<submissionId>.<ext>.

/** Attach (or replace) the member's own insurance certificate on their submission. */
export async function uploadOwnInsuranceEvidence(actor: Actor, submissionId: string, bytes: Uint8Array, mime: string, filename: string): Promise<EvidenceUploadResult> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status)) return { ok: false, reason: "not_found" };
  const ext = EVIDENCE_EXT[mime];
  if (!ext) return { ok: false, reason: "bad_type" };
  if (bytes.length === 0 || bytes.length > MAX_CPD_EVIDENCE_BYTES) return { ok: false, reason: "too_big" };
  const key = `insurance-evidence/${sub.id}.${ext}`;
  if (!(await putObject(key, bytes, mime))) return { ok: false, reason: "storage" };
  if (sub.insuranceEvidenceKey && sub.insuranceEvidenceKey !== key) await deleteObject(sub.insuranceEvidenceKey, { everywhere: true });
  await db.update(accreditationSubmissions).set({ insuranceEvidenceKey: key, insuranceEvidenceName: filename.slice(0, 200), insuranceEvidenceMime: mime, updatedAt: new Date() }).where(eq(accreditationSubmissions.id, sub.id));
  return { ok: true };
}

/** Remove the member's own insurance certificate. */
export async function removeOwnInsuranceEvidence(actor: Actor, submissionId: string): Promise<boolean> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status) || !sub.insuranceEvidenceKey) return false;
  await deleteObject(sub.insuranceEvidenceKey, { everywhere: true });
  await db.update(accreditationSubmissions).set({ insuranceEvidenceKey: null, insuranceEvidenceName: null, insuranceEvidenceMime: null, updatedAt: new Date() }).where(eq(accreditationSubmissions.id, sub.id));
  return true;
}

/** Insurance-certificate metadata for the serving route. Gated: the owning member
 *  or staff (the Registration Officer reviewing). Null if missing/forbidden. */
export async function getInsuranceEvidenceFile(actor: Actor, submissionId: string): Promise<{ key: string; mime: string; name: string; memberId: string } | null> {
  if (!actor?.id || !UUID_RE.test(submissionId)) return null;
  const [row] = await db
    .select({ key: accreditationSubmissions.insuranceEvidenceKey, mime: accreditationSubmissions.insuranceEvidenceMime, name: accreditationSubmissions.insuranceEvidenceName, memberId: accreditationSubmissions.memberId })
    .from(accreditationSubmissions)
    .where(eq(accreditationSubmissions.id, submissionId))
    .limit(1);
  if (!row?.key) return null;
  if (!isSelf(actor, row.memberId) && !can(actor, "person.ukcp-file", "read")) return null;
  return { key: row.key, mime: row.mime ?? "application/octet-stream", name: row.name ?? "insurance-certificate", memberId: row.memberId };
}

// ── The five-year reflection, uploaded (one file per submission) ─────────────
// One Word or PDF file, as the officer forwards it to the Chair. Stored at
// reflections/<submissionId>.<ext>. The file stands in for any typed text
// while it is there, and the text is kept: removing the file brings it back.

const REFLECTION_EXT: Record<(typeof REFLECTION_FILE_TYPES)[number], string> = {
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
};
const isReflectionType = (mime: string): mime is (typeof REFLECTION_FILE_TYPES)[number] => (REFLECTION_FILE_TYPES as readonly string[]).includes(mime);

/** Attach (or replace) the reflection file on the member's own five-year
 *  re-accreditation. The bytes must be what the type says. */
export async function uploadOwnReflection(actor: Actor, submissionId: string, bytes: Uint8Array, mime: string, filename: string): Promise<EvidenceUploadResult> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status) || sub.kind !== "five_year") return { ok: false, reason: "not_found" };
  if (!isReflectionType(mime)) return { ok: false, reason: "bad_type" };
  if (bytes.length === 0 || bytes.length > MAX_CPD_EVIDENCE_BYTES) return { ok: false, reason: "too_big" };
  if (!bytesMatchMime(bytes, mime)) return { ok: false, reason: "bad_type" };
  const key = `reflections/${sub.id}.${REFLECTION_EXT[mime]}`;
  if (!(await putObject(key, bytes, mime))) return { ok: false, reason: "storage" };
  if (sub.reflectionKey && sub.reflectionKey !== key) await deleteObject(sub.reflectionKey, { everywhere: true });
  await db
    .update(accreditationSubmissions)
    .set({ reflectionKey: key, reflectionName: filename.slice(0, 200), reflectionMime: mime, updatedAt: new Date() })
    .where(eq(accreditationSubmissions.id, sub.id));
  return { ok: true };
}

/** Remove the reflection file from the member's own five-year re-accreditation. */
export async function removeOwnReflection(actor: Actor, submissionId: string): Promise<boolean> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status) || !sub.reflectionKey) return false;
  await deleteObject(sub.reflectionKey, { everywhere: true });
  await db.update(accreditationSubmissions).set({ reflectionKey: null, reflectionName: null, reflectionMime: null, updatedAt: new Date() }).where(eq(accreditationSubmissions.id, sub.id));
  return true;
}
