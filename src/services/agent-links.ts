import { createHash, randomBytes } from "node:crypto";

import { and, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import type { UploadFor } from "../db/schema/api-keys.js";
import { agentLinks } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { DOCUMENT_MAX_BYTES, DOCUMENT_TYPES, IMAGE_MAX_BYTES, IMAGE_TYPES, isUuid } from "../lib/site-blocks.js";
import { errorStatus, ServiceError } from "./authz.js";
import { CAMPAIGN_IMAGE_TYPES, MAX_CAMPAIGN_IMAGE_BYTES } from "./campaigns-drafts.js";
import { EVENT_ATTACHMENT_TYPES, MAX_EVENT_ATTACHMENT_BYTES } from "./events-fields.js";
import { MAX_PHOTO_BYTES, PHOTO_TYPES } from "./members-photo.js";
import { deleteObject, getObject, putObject, streamObject, type FileStream } from "./storage.js";

// A KEY'S SHORT-LIVED LINKS (agent_links). Three kinds, each bound to the key
// that asked for it and dead the moment that key is revoked, paused or expires:
//
// UPLOAD (`upload_link`, then `upload_file` with its upload_id). A file's
// bytes can be 30 MB; through the model as base64 that is 40 MB of tokens, so
// an agent with a shell sends them here instead (`curl --data-binary`), once,
// within the hour. They wait in storage, unread and unserved, until
// a tool takes them and runs the screen's own upload over them, every check
// unchanged. A link is for one kind of upload and, but for the library and a
// whole issue, one record (`UPLOAD_KINDS`): another tool or record refuses it.
// Harbour never fetches a URL an agent names.
//
// DOWNLOAD (`export_website`). The website as a zip, once, within 15 minutes,
// built when the link is fetched and only as its key may still read it.
//
// PREVIEW (`page_preview`). A read-only link to a page, its draft or what the
// site shows, as a signed-out visitor sees it, for 15 minutes: so an agent can
// look at its work in its own browser on a site that is Signed-in only. It
// shows nothing the key could not already read (`get_page`).

export const UPLOAD_LINK_MINUTES = 60;
export const PREVIEW_LINK_MINUTES = 15;
export const DOWNLOAD_LINK_MINUTES = 15;
/** The most one upload to the library may send: the larger of the screen's two caps. */
export const UPLOAD_MAX_BYTES = Math.max(IMAGE_MAX_BYTES, DOCUMENT_MAX_BYTES);
/** A journal PDF, article or issue: the screens' one ceiling. */
export const PDF_MAX_BYTES = 100 * 1024 * 1024;

/** Where an upload link's bytes wait. */
const uploadKey = (linkId: string): string => `agent-uploads/${linkId}`;

const hash = (token: string): string => createHash("sha256").update(token).digest("hex");
const newToken = (): string => randomBytes(32).toString("base64url");
const minutesOn = (m: number): Date => new Date(Date.now() + m * 60_000);
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** The types an upload may say it is: the screen's (lib/site-blocks.ts). */
export const UPLOAD_TYPES: readonly string[] = [...IMAGE_TYPES, ...Object.keys(DOCUMENT_TYPES)];

/** What each kind of link takes: its screen's types and size. */
export const UPLOAD_KINDS: Record<UploadFor, { types: readonly string[]; maxBytes: number }> = {
  website_file: { types: UPLOAD_TYPES, maxBytes: UPLOAD_MAX_BYTES },
  person_photo: { types: PHOTO_TYPES, maxBytes: MAX_PHOTO_BYTES },
  speaker_photo: { types: PHOTO_TYPES, maxBytes: MAX_PHOTO_BYTES },
  event_picture: { types: IMAGE_TYPES, maxBytes: IMAGE_MAX_BYTES },
  event_file: { types: EVENT_ATTACHMENT_TYPES, maxBytes: MAX_EVENT_ATTACHMENT_BYTES },
  email_image: { types: CAMPAIGN_IMAGE_TYPES, maxBytes: MAX_CAMPAIGN_IMAGE_BYTES },
  article_pdf: { types: ["application/pdf"], maxBytes: PDF_MAX_BYTES },
  new_article_pdf: { types: ["application/pdf"], maxBytes: PDF_MAX_BYTES },
  issue_pdf: { types: ["application/pdf"], maxBytes: PDF_MAX_BYTES },
};

/** One kind of upload, onto one record (`recordId` null for the library and a whole issue). */
export type UploadTarget = { uploadFor: UploadFor; recordId: string | null };

const tooLarge = (max: number): string => `That file is too large (${max / 1024 / 1024} MB maximum).`;

/** The caller has checked that the key may make this upload (services/agent-uploads.ts `assertUploadTarget`). */
export async function createUploadLink(keyId: string, target: UploadTarget = { uploadFor: "website_file", recordId: null }): Promise<{ upload_id: string; upload_url: string; expires_at: string; max_bytes: number }> {
  const token = newToken();
  const expiresAt = minutesOn(UPLOAD_LINK_MINUTES);
  const [row] = await db
    .insert(agentLinks)
    .values({ purpose: "upload", tokenHash: hash(token), keyId, uploadFor: target.uploadFor, recordId: target.recordId, expiresAt })
    .returning({ id: agentLinks.id });
  return { upload_id: row!.id, upload_url: `${baseUrl()}/api/agent-upload/${token}`, expires_at: expiresAt.toISOString(), max_bytes: UPLOAD_KINDS[target.uploadFor].maxBytes };
}

/** A live link of this kind by its token, with its key still good; null otherwise. */
async function liveLink(token: string, purpose: "upload" | "preview" | "download"): Promise<typeof agentLinks.$inferSelect | null> {
  if (!TOKEN_RE.test(token)) return null;
  const [row] = await db.select().from(agentLinks).where(eq(agentLinks.tokenHash, hash(token))).limit(1);
  if (!row || row.purpose !== purpose || row.expiresAt.getTime() <= Date.now()) return null;
  const { checkKeyById } = await import("./api-keys.js");
  if (!(await checkKeyById(row.keyId)).ok) return null;
  return row;
}

/** Read a request body, refusing it once it passes `cap`. */
async function readCapped(body: ReadableStream<Uint8Array> | null, cap: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/**
 * The upload link's route (src/pages/api/agent-upload/[token].ts): the bytes,
 * once, as the type the sender names. Nothing is checked here but the link,
 * the type's name and the size: the tool that takes them runs the screen's checks.
 */
export async function receiveUpload(token: string, request: Request): Promise<Response> {
  const link = await liveLink(token, "upload");
  if (!link) return Response.json({ error: "That upload link has expired or is not valid. Ask upload_link for a new one." }, { status: 404 });
  if (link.receivedAt) return Response.json({ error: "That upload link has been used. Ask upload_link for a new one." }, { status: 409 });
  const { types, maxBytes } = UPLOAD_KINDS[link.uploadFor ?? "website_file"];
  const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!types.includes(type)) return Response.json({ error: `Send the file with its Content-Type: one of ${types.join(", ")}.` }, { status: 415 });
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > maxBytes) return Response.json({ error: tooLarge(maxBytes) }, { status: 413 });
  const bytes = await readCapped(request.body, maxBytes);
  if (!bytes) return Response.json({ error: tooLarge(maxBytes) }, { status: 413 });
  if (bytes.byteLength === 0) return Response.json({ error: "No file came with that request." }, { status: 400 });
  const key = uploadKey(link.id);
  // Claimed before the write, so two requests at once store one file.
  const [claimed] = await db
    .update(agentLinks)
    .set({ receivedAt: new Date(), storageKey: key, contentType: type, sizeBytes: bytes.byteLength })
    .where(and(eq(agentLinks.id, link.id), isNull(agentLinks.receivedAt)))
    .returning({ id: agentLinks.id });
  if (!claimed) return Response.json({ error: "That upload link has been used. Ask upload_link for a new one." }, { status: 409 });
  if (!(await putObject(key, bytes, "application/octet-stream"))) {
    await db.update(agentLinks).set({ receivedAt: null, storageKey: null, contentType: null, sizeBytes: null }).where(eq(agentLinks.id, link.id));
    return Response.json({ error: "The file couldn't be saved. Try again." }, { status: 503 });
  }
  return Response.json({ received: true, upload_id: link.id, bytes: bytes.byteLength, content_type: type, next: "Call the upload's own tool with this upload_id." });
}

/** `spend` does the work the bytes are for, once: a second call holding the
 *  same upload is refused, and a failure leaves the upload to be used again. */
export type Bytes = { bytes: Uint8Array; mime: string; spend: <T>(work: () => Promise<T>) => Promise<T> };
export type UploadBytesArgs = { upload_id?: string; content_base64?: string; content_type?: string };

/** An upload's bytes for `target`, from its link or inline; one way, not both. */
export async function bytesOf(keyId: string, a: UploadBytesArgs, target: UploadTarget): Promise<Bytes> {
  if ((a.upload_id === undefined) === (a.content_base64 === undefined)) throw new ServiceError("invalid", "Give the file as upload_id (from upload_link) or as content_base64, one of the two.");
  if (a.upload_id) return takeUpload(keyId, a.upload_id, target);
  if (!a.content_type) throw new ServiceError("invalid", "Give content_type with content_base64.");
  const clean = a.content_base64!.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) throw new ServiceError("invalid", "content_base64 is not base64.");
  const { types, maxBytes } = UPLOAD_KINDS[target.uploadFor];
  const mime = a.content_type.toLowerCase();
  if (!types.includes(mime)) throw new ServiceError("invalid", `That type of file can't be used here: one of ${types.join(", ")}.`);
  const bytes = new Uint8Array(Buffer.from(clean, "base64"));
  if (bytes.byteLength > maxBytes) throw new ServiceError("invalid", tooLarge(maxBytes));
  if (bytes.byteLength === 0) throw new ServiceError("invalid", "That file is empty.");
  return { bytes, mime, spend: (work) => work() };
}

/** The bytes waiting under an upload_id this key was given for `target`. */
export async function takeUpload(keyId: string, uploadId: string, target: UploadTarget = { uploadFor: "website_file", recordId: null }): Promise<Bytes> {
  const [row] = isUuid(uploadId) ? await db.select().from(agentLinks).where(eq(agentLinks.id, uploadId)).limit(1) : [];
  if (!row || row.purpose !== "upload" || row.keyId !== keyId) throw new ServiceError("not_found", "No upload has that upload_id. Ask upload_link for a link and send the file to it first.");
  if ((row.uploadFor ?? "website_file") !== target.uploadFor || (row.recordId ?? null) !== (target.recordId?.toLowerCase() ?? null)) {
    throw new ServiceError("invalid", `That upload link was made for another upload. Ask upload_link for one with for: ${target.uploadFor}${target.recordId ? " and this record_id" : ""}.`);
  }
  const used = () => new ServiceError("invalid", "That upload has been used. Ask upload_link for a new link and send the file again.");
  if (row.receivedAt && !row.storageKey) throw used();
  if (!row.receivedAt || !row.storageKey) throw new ServiceError("invalid", "Nothing has been sent to that upload link yet: send the file to its upload_url first.");
  if (row.expiresAt.getTime() <= Date.now()) throw new ServiceError("invalid", "That upload has expired. Ask upload_link for a new link and send the file again.");
  const bytes = await getObject(row.storageKey);
  if (!bytes) throw new ServiceError("invalid", "That upload's file is missing. Ask upload_link for a new link and send it again.");
  const key = row.storageKey;
  return {
    bytes,
    mime: row.contentType ?? "",
    spend: async (work) => {
      // Claimed by taking the key off the row, in one statement.
      const [claimed] = await db
        .update(agentLinks)
        .set({ storageKey: null })
        .where(and(eq(agentLinks.id, row.id), eq(agentLinks.storageKey, key)))
        .returning({ id: agentLinks.id });
      if (!claimed) throw used();
      let out;
      try {
        out = await work();
      } catch (e) {
        await db.update(agentLinks).set({ storageKey: key }).where(eq(agentLinks.id, row.id));
        throw e;
      }
      // The file first: a refused delete leaves the spent row for the prune.
      if (await deleteObject(key, { everywhere: true })) await db.delete(agentLinks).where(eq(agentLinks.id, row.id));
      return out;
    },
  };
}

export async function createPreviewLink(keyId: string, pageId: string, draft: boolean, asMember = false): Promise<{ preview_url: string; expires_at: string }> {
  const token = newToken();
  const expiresAt = minutesOn(PREVIEW_LINK_MINUTES);
  await db.insert(agentLinks).values({ purpose: "preview", tokenHash: hash(token), keyId, pageId, draft, asMember, expiresAt });
  return { preview_url: `${baseUrl()}/agent-preview/${token}`, expires_at: expiresAt.toISOString() };
}

/** The page a preview link shows, or null when the link is dead. */
export async function previewTarget(token: string): Promise<{ pageId: string; draft: boolean; asMember: boolean } | null> {
  const link = await liveLink(token, "preview");
  return link?.pageId ? { pageId: link.pageId, draft: link.draft === true, asMember: link.asMember === true } : null;
}

export async function createDownloadLink(keyId: string): Promise<{ download_url: string; expires_at: string }> {
  const token = newToken();
  const expiresAt = minutesOn(DOWNLOAD_LINK_MINUTES);
  await db.insert(agentLinks).values({ purpose: "download", tokenHash: hash(token), keyId, expiresAt });
  return { download_url: `${baseUrl()}/api/agent-download/${token}`, expires_at: expiresAt.toISOString() };
}

/**
 * The download link's route (src/pages/api/agent-download/[token].ts): the
 * website as a zip, once, built as the link's key reads it now (its owner's
 * role, narrowed by its grants), through the screen's own export and audit.
 */
export async function sendDownload(token: string): Promise<Response> {
  const dead = () => Response.json({ error: "That download link has been used, has expired or is not valid. Ask export_website for a new one." }, { status: 404 });
  const link = await liveLink(token, "download");
  if (!link) return dead();
  const { checkKeyById } = await import("./api-keys.js");
  const auth = await checkKeyById(link.keyId);
  if (!auth.ok) return dead();
  // Claimed before the build, so two requests at once get one file.
  const [claimed] = await db
    .update(agentLinks)
    .set({ receivedAt: new Date() })
    .where(and(eq(agentLinks.id, link.id), isNull(agentLinks.receivedAt)))
    .returning({ id: agentLinks.id });
  if (!claimed) return dead();
  const { actorFor } = await import("./auth.js");
  const { exportWebsite } = await import("./site-export.js");
  const { contentDisposition } = await import("../lib/content-disposition.js");
  const actor = { ...actorFor(auth.member)!, viaKey: { id: auth.key.id, name: auth.key.name, grants: auth.key.grants } };
  try {
    const { filename, bytes } = await exportWebsite(actor);
    return new Response(bytes as unknown as BodyInit, { headers: { "content-type": "application/zip", "content-disposition": contentDisposition("attachment", filename) } });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
}

/** The nightly housekeeping: expired links go, and any bytes still waiting. An
 *  upload whose file storage refuses to delete keeps its row for the next
 *  night, so no file is left with nothing naming it. */
export async function pruneAgentLinks(): Promise<number> {
  const expired = await db
    .select({ id: agentLinks.id, purpose: agentLinks.purpose })
    .from(agentLinks)
    .where(lt(agentLinks.expiresAt, sql`now()`));
  const gone: string[] = [];
  // By the row's id, never its `storageKey`: a claimed upload has none, and a
  // restart during the save would leave the sent file (location data and all)
  // with nothing naming it, out of an erasure's reach.
  for (const l of expired) if (l.purpose !== "upload" || (await deleteObject(uploadKey(l.id), { everywhere: true }))) gone.push(l.id);
  if (gone.length) await db.delete(agentLinks).where(inArray(agentLinks.id, gone));
  return gone.length;
}

/** What a preview link shows: the page's draft or what the site shows, by its
 *  address. Null when the link is dead, the page has gone, or (live) it is not
 *  on the site. Its pictures are drawn from the link's own address
 *  (`previewImage`), so they show while the site is Signed-in only. */
export async function previewPage(token: string): Promise<{ page: import("../lib/site-blocks.js").SitePageContent; slug: string; draft: boolean; asMember: boolean } | null> {
  const found = await previewContent(token);
  if (!found) return null;
  const { parsePageContent } = await import("../lib/site-blocks.js");
  const drawn = JSON.stringify(found.content).replace(PAGE_IMAGE, (_m, id: string) => `/agent-preview/${token}/image/${id}`);
  return { page: parsePageContent(JSON.parse(drawn)), slug: found.slug, draft: found.draft, asMember: found.asMember };
}

/** A picture's address in stored page content (services/site-media.ts `imageUrl`). */
const PAGE_IMAGE = /\/api\/website\/image\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

async function previewContent(token: string): Promise<{ content: unknown; slug: string; draft: boolean; asMember: boolean } | null> {
  const target = await previewTarget(token);
  if (!target) return null;
  const { sitePages } = await import("../db/schema/index.js");
  const [row] = await db.select({ slug: sitePages.slug, draft: sitePages.draft, published: sitePages.published }).from(sitePages).where(eq(sitePages.id, target.pageId)).limit(1);
  if (!row) return null;
  const content = target.draft ? row.draft : row.published;
  return content ? { content, slug: row.slug, draft: target.draft, asMember: target.asMember } : null;
}

/**
 * A picture on a preview link's page, served under the link: only a picture
 * that page shows, and never a members-only one (the document route's to
 * answer, signed in). Null for anything else.
 */
export async function previewImage(token: string, fileId: string): Promise<(FileStream & { contentType: string; filename: string }) | null> {
  const found = await previewContent(token);
  if (!found) return null;
  const used = new Set([...JSON.stringify(found.content).matchAll(PAGE_IMAGE)].map((m) => m[1]!.toLowerCase()));
  if (!used.has(fileId.toLowerCase()) && !(await documentCoverIds(found.content)).has(fileId.toLowerCase())) return null;
  const { getFileMetaForServing } = await import("./site-media.js");
  const meta = await getFileMetaForServing(fileId);
  const { isPictureType } = await import("../lib/site-files.js");
  if (!meta || meta.membersOnly || !isPictureType(meta.contentType)) return null;
  const stored = await streamObject(meta.storageKey);
  return stored && { ...stored, contentType: meta.contentType, filename: meta.filename };
}

/** The covers a page's Document lists draw beside their files: pictures the
 *  page shows that its content does not name (PageBlocks resolves them when it
 *  renders). */
async function documentCoverIds(content: unknown): Promise<Set<string>> {
  const { parsePageContent } = await import("../lib/site-blocks.js");
  const { bodyFolderIds } = await import("../lib/page-body.js");
  const { listPublicFolders } = await import("./site-media.js");
  const ids = new Set<string>();
  const walk = (l: import("./site-media.js").FolderListing): void => {
    for (const f of l.files) if (f.cover) ids.add(f.cover.id.toLowerCase());
    l.folders.forEach(walk);
  };
  for (const listing of (await listPublicFolders(bodyFolderIds(parsePageContent(content).body))).values()) walk(listing);
  return ids;
}

/** A page's Document list covers, drawn under the preview link's token. */
export function previewCovers(token: string): (id: string) => string {
  return (id) => `/agent-preview/${token}/image/${id}`;
}
