import { and, eq, isNull } from "drizzle-orm";

import { db } from "../db/client.js";
import { emailCampaigns, events, journalArticles, journalIssues, members, siteFiles } from "../db/schema/index.js";
import type { UploadFor } from "../db/schema/api-keys.js";
import { baseUrl } from "../lib/env.js";
import { UUID_RE } from "../lib/ids.js";
import { bytesOf, type UploadBytesArgs } from "./agent-links.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { assertEventAccess, assertEventsChange } from "./event-access.js";
import { BIN_DAYS } from "./site-file-bin.js";
import { deleteObject } from "./storage.js";

// THE SCREENS' OTHER UPLOADS, THROUGH A KEY (14 Dec 2026: uploads are parity):
// a person's photos, an event's picture and files, a journal PDF. Each takes
// its bytes as `upload_file` does (services/agent-links.ts), from a link made
// for that kind and record, and runs the screen's own service, every check
// theirs. The bytes are untrusted, as anyone's upload is. A campaign's image
// is in services/mcp-emails.ts, beside the draft it goes into.

const NOUNS: Record<UploadFor, string> = {
  website_file: "file",
  person_photo: "person",
  speaker_photo: "person",
  event_picture: "event",
  event_file: "event",
  email_image: "campaign",
  article_pdf: "article",
  new_article_pdf: "issue",
  issue_pdf: "issue",
};

async function found(table: typeof events | typeof emailCampaigns | typeof journalArticles | typeof journalIssues, id: string): Promise<boolean> {
  const [row] = await db.select({ id: table.id }).from(table).where(eq(table.id, id)).limit(1);
  return !!row;
}

async function assertPerson(id: string): Promise<{ avatar: string | null; speaker: string | null }> {
  const [m] = await db
    .select({ avatar: members.avatarPath, speaker: members.speakerPhotoPath })
    .from(members)
    .where(and(eq(members.id, id), isNull(members.deletedAt)))
    .limit(1);
  if (!m) throw new ServiceError("not_found", "No such person: search_people finds them.");
  return m;
}

const personLink = (id: string): string => `${baseUrl()}/admin/people/${id}`;

function assertNoPhoto(has: string | null, what: string): void {
  if (has) throw new ServiceError("invalid", `They already have a ${what}: replace_person_photo changes it, keeping the old one.`);
}

function assertHasPhoto(has: string | null, what: string): void {
  if (!has) throw new ServiceError("invalid", `They have no ${what}: add_person_photo adds one.`);
}

/**
 * May `actor` upload this, onto this record? The screen's own gate, then that
 * the record is there to take it. Asked when the link is made and again when
 * the bytes are used.
 */
export async function assertUploadTarget(actor: Actor, uploadFor: UploadFor, recordId: string | null): Promise<void> {
  const none = uploadFor === "website_file" || uploadFor === "issue_pdf";
  if (none && recordId) throw new ServiceError("invalid", `An upload for ${uploadFor} takes no record_id.`);
  if (!none && !(recordId && UUID_RE.test(recordId))) throw new ServiceError("invalid", `An upload for ${uploadFor} needs record_id: the ${NOUNS[uploadFor]}'s id.`);
  const id = recordId!;
  const missing = () => new ServiceError("not_found", `No such ${NOUNS[uploadFor]}.`);
  switch (uploadFor) {
    case "website_file": {
      const { assertLibraryUpload } = await import("./site-media.js");
      assertLibraryUpload(actor);
      return;
    }
    case "person_photo": {
      assertSection(actor, "people", "write");
      await assertPerson(id);
      return;
    }
    case "speaker_photo": {
      assertEventsChange(actor);
      await assertPerson(id);
      const { assertMayChangePhoto } = await import("./speaker-photo.js");
      await assertMayChangePhoto(actor, id);
      return;
    }
    case "event_picture":
    case "event_file": {
      await assertEventAccess(actor, id, "write");
      if (!(await found(events, id))) throw missing();
      return;
    }
    case "email_image": {
      assertSection(actor, "emails", "write");
      if (!(await found(emailCampaigns, id))) throw missing();
      return;
    }
    case "article_pdf":
    case "new_article_pdf":
    case "issue_pdf": {
      assertSection(actor, "journal", "write");
      if (uploadFor === "article_pdf" && !(await found(journalArticles, id))) throw missing();
      if (uploadFor === "new_article_pdf" && !(await found(journalIssues, id))) throw missing();
      return;
    }
  }
}

// ── A person's photos ────────────────────────────────────────────────────────

export const PHOTO_KINDS = ["profile", "speaker"] as const;
export type PhotoArgs = UploadBytesArgs & { person_id: string; kind: (typeof PHOTO_KINDS)[number] };

const photoTarget = (a: { person_id: string; kind: PhotoArgs["kind"] }) => ({ uploadFor: a.kind === "speaker" ? ("speaker_photo" as const) : ("person_photo" as const), recordId: a.person_id });

const photoWord = (kind: PhotoArgs["kind"]) => `${kind} photo`;

/** The screen's gate, then that there is (or is not) a photo of that kind. */
async function photoPlan(actor: Actor, a: { person_id: string; kind: PhotoArgs["kind"] }, want: "none" | "one") {
  const target = photoTarget(a);
  await assertUploadTarget(actor, target.uploadFor, target.recordId);
  const held = (await assertPerson(a.person_id))[a.kind === "speaker" ? "speaker" : "avatar"];
  if (want === "none") assertNoPhoto(held, photoWord(a.kind));
  else assertHasPhoto(held, photoWord(a.kind));
  return target;
}

/** The dry run: every check, nothing stored, the bytes left waiting. */
export async function personPhotoCheck(actor: Actor, keyId: string, a: PhotoArgs, want: "none" | "one" = "none"): Promise<Record<string, unknown>> {
  const got = await bytesOf(keyId, a, await photoPlan(actor, a, want));
  const what = { photo: a.kind, person_id: a.person_id, bytes: got.bytes.byteLength };
  return want === "none" ? { would_add: what } : { would_replace: what };
}

async function savePhoto(actor: Actor, keyId: string, a: PhotoArgs, want: "none" | "one"): Promise<{ binned: string | null }> {
  const got = await bytesOf(keyId, a, await photoPlan(actor, a, want));
  const upload = a.kind === "speaker" ? (await import("./speaker-photo.js")).uploadSpeakerPhoto : (await import("./members-photo.js")).uploadMemberPhoto;
  let binned: string | null = null;
  await got.spend(async () => {
    // Whether there is a photo is asked again under the lock the save takes.
    const r = await upload(actor, a.person_id, got.bytes, got.mime, want === "none" ? { onlyIfNone: true } : { onlyIfSome: true });
    if (r.ok) {
      binned = r.binned;
      return;
    }
    if (r.reason === "has_photo" || r.reason === "no_photo") await photoPlan(actor, a, want);
    throw new ServiceError(r.reason === "not_found" ? "not_found" : "invalid", r.reason === "storage" ? "The photo couldn't be saved. Try again." : "That isn't a JPEG, PNG or WebP photo within 5 MB and 50 megapixels.");
  });
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action: want === "none" ? "member.photo_added" : "member.photo_replaced", subjectId: a.person_id, detail: { photo: a.kind } });
  return { binned };
}

export async function addPersonPhoto(actor: Actor, keyId: string, a: PhotoArgs): Promise<Record<string, unknown>> {
  await savePhoto(actor, keyId, a, "none");
  return { added: true, person_id: a.person_id, harbour_link: personLink(a.person_id) };
}

export async function replacePersonPhoto(actor: Actor, keyId: string, a: PhotoArgs): Promise<Record<string, unknown>> {
  const { binned } = await savePhoto(actor, keyId, a, "one");
  return { replaced: true, person_id: a.person_id, old_photo_in_bin: binned ? { id: binned, days: BIN_DAYS } : null, harbour_link: personLink(a.person_id) };
}

export type PhotoRemoveArgs = { person_id: string; kind: PhotoArgs["kind"] };

export async function removePhotoCheck(actor: Actor, a: PhotoRemoveArgs): Promise<Record<string, unknown>> {
  await photoPlan(actor, a, "one");
  return { would_remove: { photo: a.kind, person_id: a.person_id } };
}

export async function removePersonPhoto(actor: Actor, a: PhotoRemoveArgs): Promise<Record<string, unknown>> {
  await photoPlan(actor, a, "one");
  const remove = a.kind === "speaker" ? (await import("./speaker-photo.js")).removeSpeakerPhoto : (await import("./members-photo.js")).removeMemberPhoto;
  let binned: string | null = null;
  const r = await remove(actor, a.person_id, { onBinned: (id) => void (binned = id) });
  if (r !== "removed") throw new ServiceError("invalid", r === "storage" ? "The photo couldn't be removed. Try again." : "There is no photo to remove.");
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action: "member.photo_removed", subjectId: a.person_id, detail: { photo: a.kind } });
  return { removed: true, person_id: a.person_id, old_photo_in_bin: binned ? { id: binned, days: BIN_DAYS } : null, harbour_link: personLink(a.person_id) };
}

// ── An event's picture and files ─────────────────────────────────────────────

export const EVENT_UPLOADS = ["picture", "file"] as const;
export type EventUploadArgs = UploadBytesArgs & { event_id: string; as: (typeof EVENT_UPLOADS)[number]; file_name?: string; description?: string; file_id?: string };

/** The most files one event holds (services/events-fields.ts `cleanAttachments`). */
const MOST_EVENT_FILES = 10;

/** What the call would do, refused where it would be refused. */
async function eventPlan(actor: Actor, a: EventUploadArgs) {
  const uploadFor = a.as === "picture" ? ("event_picture" as const) : ("event_file" as const);
  await assertUploadTarget(actor, uploadFor, a.event_id);
  const [event] = await db
    .select({ title: events.title, published: events.published, attachments: events.attachments, imageId: events.imageId, cancelledAt: events.cancelledAt })
    .from(events)
    .where(eq(events.id, a.event_id))
    .limit(1);
  // As `change_live_event` refuses it.
  if (event!.cancelledAt) throw new ServiceError("invalid", "This event is cancelled, so it can't be changed with an API key.");
  if (a.file_id !== undefined) {
    if (a.as !== "picture" || a.upload_id !== undefined || a.content_base64 !== undefined) throw new ServiceError("invalid", "file_id is a picture already in the library, for as: picture, with no upload.");
    const { listImageRefs } = await import("./site-media.js");
    if (!(await listImageRefs([a.file_id])).size) throw new ServiceError("not_found", "No picture in the library has that file_id: website_files lists them.");
  } else if (!a.file_name) throw new ServiceError("invalid", "Give file_name, the file's own name with its extension.");
  if (a.as === "file" && event!.attachments.length >= MOST_EVENT_FILES) throw new ServiceError("invalid", `An event holds at most ${MOST_EVENT_FILES} files: take one off in Harbour first.`);
  return { event: event!, target: { uploadFor, recordId: a.event_id } };
}

export async function eventUploadCheck(actor: Actor, keyId: string, a: EventUploadArgs): Promise<Record<string, unknown>> {
  const { event, target } = await eventPlan(actor, a);
  if (a.file_id === undefined) await bytesOf(keyId, a, target);
  return { would_add: { as: a.as, event_id: a.event_id }, on_site: event.published };
}

/** The event's picture as a person reads it, for the record of one replaced. */
export async function pictureName(id: string): Promise<string> {
  const [f] = await db.select({ title: siteFiles.title }).from(siteFiles).where(eq(siteFiles.id, id)).limit(1);
  return f?.title ?? "a picture since deleted";
}

export async function addEventUpload(actor: Actor, keyId: string, a: EventUploadArgs): Promise<Record<string, unknown>> {
  const { event, target } = await eventPlan(actor, a);
  const { updateEvent } = await import("./events.js");
  const replaced = a.as === "picture" && event.imageId ? { id: event.imageId, name: await pictureName(event.imageId) } : null;
  let added: Record<string, unknown>;
  if (a.file_id !== undefined) {
    await updateEvent(actor, a.event_id, { imageId: a.file_id });
    added = { file_id: a.file_id };
  } else {
    const got = await bytesOf(keyId, a, target);
    added = await got.spend(async () => {
      if (a.as === "picture") {
        const { uploadPicture } = await import("./site-media.js");
        const saved = await uploadPicture(actor, "events", { bytes: got.bytes, mime: got.mime, filename: a.file_name!, ...(a.description !== undefined ? { alt: a.description } : {}) });
        await updateEvent(actor, a.event_id, { imageId: saved.id });
        return { file_id: saved.id };
      }
      const { uploadEventAttachment } = await import("./events-fields.js");
      const r = await uploadEventAttachment(actor, a.event_id, got.bytes, got.mime, a.file_name!);
      if (!r.ok) throw new ServiceError("invalid", r.reason === "storage" ? "The file couldn't be saved. Try again." : "Use a PDF, Word document or image within 15 MB, whose contents are what its type says.");
      let saved;
      try {
        // Added to the list as it stands at the save, not as read above.
        saved = await updateEvent(actor, a.event_id, { attachmentsAdd: [r.attachment] });
      } catch (e) {
        await deleteObject(r.attachment.key);
        throw e;
      }
      return { file_name: r.attachment.name, attachment_key: r.attachment.key, files_on_event: saved!.attachments.length };
    });
  }
  // A key's change to a draft is on the trail already (services/events.ts);
  // a picture replaced is named either way.
  if (event.published || replaced) {
    const { recordAudit } = await import("./audit.js");
    await recordAudit({ actor, action: event.published ? "event.changed" : "event.draft_changed", subjectLabel: event.title, detail: { eventId: a.event_id, fields: [a.as], ...(replaced ? { replacedPicture: replaced.name } : {}) } });
  }
  return { added: true, event_id: a.event_id, ...added, ...(replaced ? { replaced_picture: replaced } : {}), on_site: event.published, harbour_link: `${baseUrl()}/admin/events/${a.event_id}` };
}

// ── A journal PDF ────────────────────────────────────────────────────────────

export const PDF_UPLOADS = ["new_article", "article", "article_pdf_only", "issue"] as const;
export type PdfArgs = UploadBytesArgs & { as: (typeof PDF_UPLOADS)[number]; issue_id?: string; article_id?: string; section_id?: string; reason?: string; file_name: string };

function pdfTarget(a: PdfArgs) {
  const takes = { new_article: ["issue_id", "section_id"], article: ["article_id"], article_pdf_only: ["article_id"], issue: [] as string[] }[a.as];
  const extra = (["issue_id", "article_id", "section_id"] as const).filter((k) => a[k] !== undefined && !takes.includes(k));
  if (extra.length) throw new ServiceError("invalid", `as: ${a.as} takes no ${extra.join(" or ")}.`);
  if (a.reason !== undefined && a.as !== "article_pdf_only") throw new ServiceError("invalid", `as: ${a.as} takes no reason.`);
  if (a.as === "new_article") return { uploadFor: "new_article_pdf" as const, recordId: a.issue_id ?? null };
  if (a.as === "article" || a.as === "article_pdf_only") return { uploadFor: "article_pdf" as const, recordId: a.article_id ?? null };
  return { uploadFor: "issue_pdf" as const, recordId: null };
}

async function pdfPlan(actor: Actor, a: PdfArgs) {
  const target = pdfTarget(a);
  await assertUploadTarget(actor, target.uploadFor, target.recordId);
  if (!a.file_name.toLowerCase().endsWith(".pdf")) throw new ServiceError("invalid", "file_name must end .pdf.");
  if (a.as === "article_pdf_only") {
    if (!a.reason?.trim()) throw new ServiceError("invalid", "Give reason: why the PDF is being replaced, kept with the previous version.");
    return target; // no build, so no pipeline
  }
  const { isPipelineConfigured } = await import("./pipeline-client.js");
  if (!isPipelineConfigured()) throw new ServiceError("invalid", "The journal pipeline is not configured on this deployment, so a PDF cannot be read.");
  return target;
}

export async function journalPdfCheck(actor: Actor, keyId: string, a: PdfArgs): Promise<Record<string, unknown>> {
  const got = await bytesOf(keyId, a, await pdfPlan(actor, a));
  if (a.as === "article_pdf_only") {
    const { articlePdfPlan } = await import("./article-corrections.js");
    const plan = await articlePdfPlan(actor, a.article_id!, got.bytes);
    if (plan.same) throw new ServiceError("invalid", "That is the PDF the article has already.");
    if (plan.refusals.length) throw new ServiceError("invalid", plan.refusals.map((r) => r.message).join(" "));
    return { would_replace: { id: a.article_id, pages: plan.pageCount, bytes_before: plan.sizes.was, bytes_after: plan.sizes.now }, to_check: plan.checks.map((c) => c.message) };
  }
  return { would_start: { as: a.as, bytes: got.bytes.byteLength } };
}

/** Start the build the screen starts. Checking it and publishing it stay in
 *  Harbour: publishing deposits DOIs at Crossref. */
export async function uploadJournalPdf(actor: Actor, keyId: string, a: PdfArgs): Promise<Record<string, unknown>> {
  const got = await bytesOf(keyId, a, await pdfPlan(actor, a));
  if (a.as === "article_pdf_only") {
    return got.spend(async () => {
      const { replaceArticlePdf } = await import("./article-corrections.js");
      const done = await replaceArticlePdf(actor, a.article_id!, got.bytes, { reason: a.reason!, provenance: "uploaded" });
      return { replaced: true, id: a.article_id, previous_version_id: done.revisionId, pdf_sha256: done.now, ...(done.published ? { note: "The public journal site and the whole-issue PDF still have the old file." } : {}), pages: done.pageCount, to_check: done.checks.map((c) => c.message), harbour_link: `${baseUrl()}/admin/journal/${a.article_id}` };
    });
  }
  const file = { name: a.file_name, bytes: got.bytes };
  const out = await got.spend(async (): Promise<Record<string, unknown>> => {
    const rebuild = await import("./article-rebuild.js");
    if (a.as === "new_article") {
      const done = await rebuild.addArticleFromPdf(actor, { issueId: a.issue_id!, sectionId: a.section_id, file });
      return { id: done.articleId, build_id: done.build.id, harbour_link: `${baseUrl()}/admin/journal/${done.articleId}` };
    }
    if (a.as === "article") {
      const build = await rebuild.startArticleRebuild(actor, a.article_id!, file);
      return { id: a.article_id, build_id: build.id, harbour_link: `${baseUrl()}/admin/journal/${a.article_id}` };
    }
    const { startIssueBuildFromPdf } = await import("./journal-issue-upload.js");
    const build = await startIssueBuildFromPdf(actor, file);
    return { build_id: build.id, harbour_link: `${baseUrl()}/admin/journal/add-issue` };
  });
  return { started: true, ...out, still_to_do_in_harbour: "Check what was read from the PDF, then publish it (publishing deposits DOIs at Crossref).", undo: "None here: discarding the build in Harbour deletes what was read." };
}
