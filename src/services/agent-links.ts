import { createHash, randomBytes } from "node:crypto";

import { and, eq, isNull, lt, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { agentLinks } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { DOCUMENT_MAX_BYTES, DOCUMENT_TYPES, IMAGE_MAX_BYTES, IMAGE_TYPES, isUuid } from "../lib/site-blocks.js";
import { ServiceError } from "./authz.js";
import { deleteObject, getObject, putObject } from "./storage.js";

// A KEY'S SHORT-LIVED LINKS (agent_links). Two kinds, each bound to the key
// that asked for it and dead the moment that key is revoked, paused or expires:
//
// UPLOAD (`upload_link`, then `upload_file` with its upload_id). A file's
// bytes can be 30 MB; through the model as base64 that is 40 MB of tokens, so
// an agent with a shell sends them here instead (`curl --data-binary`), once,
// within the hour. They wait in storage, unread and unserved, until
// `upload_file` takes them and runs the Files screen's own upload over them
// (services/site-media.ts `uploadFile`), every check unchanged. Harbour never
// fetches a URL an agent names.
//
// PREVIEW (`page_preview`). A read-only link to a page, its draft or what the
// site shows, as a signed-out visitor sees it, for 15 minutes: so an agent can
// look at its work in its own browser on a site that is Signed-in only. It
// shows nothing the key could not already read (`get_page`).

export const UPLOAD_LINK_MINUTES = 60;
export const PREVIEW_LINK_MINUTES = 15;
/** The most one upload may send: the larger of the screen's two caps. */
export const UPLOAD_MAX_BYTES = Math.max(IMAGE_MAX_BYTES, DOCUMENT_MAX_BYTES);

const hash = (token: string): string => createHash("sha256").update(token).digest("hex");
const newToken = (): string => randomBytes(32).toString("base64url");
const minutesOn = (m: number): Date => new Date(Date.now() + m * 60_000);
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** The types an upload may say it is: the screen's (lib/site-blocks.ts). */
export const UPLOAD_TYPES: readonly string[] = [...IMAGE_TYPES, ...Object.keys(DOCUMENT_TYPES)];

export async function createUploadLink(keyId: string): Promise<{ upload_id: string; upload_url: string; expires_at: string; max_bytes: number }> {
  const token = newToken();
  const expiresAt = minutesOn(UPLOAD_LINK_MINUTES);
  const [row] = await db.insert(agentLinks).values({ purpose: "upload", tokenHash: hash(token), keyId, expiresAt }).returning({ id: agentLinks.id });
  return { upload_id: row!.id, upload_url: `${baseUrl()}/api/agent-upload/${token}`, expires_at: expiresAt.toISOString(), max_bytes: UPLOAD_MAX_BYTES };
}

/** A live link of this kind by its token, with its key still good; null otherwise. */
async function liveLink(token: string, purpose: "upload" | "preview"): Promise<typeof agentLinks.$inferSelect | null> {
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
 * the type's name and the size: `upload_file` runs the screen's checks.
 */
export async function receiveUpload(token: string, request: Request): Promise<Response> {
  const link = await liveLink(token, "upload");
  if (!link) return Response.json({ error: "That upload link has expired or is not valid. Ask upload_link for a new one." }, { status: 404 });
  if (link.receivedAt) return Response.json({ error: "That upload link has been used. Ask upload_link for a new one." }, { status: 409 });
  const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!UPLOAD_TYPES.includes(type)) return Response.json({ error: `Send the file with its Content-Type: one of ${UPLOAD_TYPES.join(", ")}.` }, { status: 415 });
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > UPLOAD_MAX_BYTES) return Response.json({ error: `That file is too large (${UPLOAD_MAX_BYTES / 1024 / 1024} MB maximum).` }, { status: 413 });
  const bytes = await readCapped(request.body, UPLOAD_MAX_BYTES);
  if (!bytes) return Response.json({ error: `That file is too large (${UPLOAD_MAX_BYTES / 1024 / 1024} MB maximum).` }, { status: 413 });
  if (bytes.byteLength === 0) return Response.json({ error: "No file came with that request." }, { status: 400 });
  const key = `agent-uploads/${link.id}`;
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
  return Response.json({ received: true, upload_id: link.id, bytes: bytes.byteLength, content_type: type, next: "Call upload_file with this upload_id." });
}

/** The bytes waiting under an upload_id this key was given, for `upload_file`. */
export async function takeUpload(keyId: string, uploadId: string): Promise<{ bytes: Uint8Array; mime: string; done: () => Promise<void> }> {
  const [row] = isUuid(uploadId) ? await db.select().from(agentLinks).where(eq(agentLinks.id, uploadId)).limit(1) : [];
  if (!row || row.purpose !== "upload" || row.keyId !== keyId) throw new ServiceError("not_found", "No upload has that upload_id. Ask upload_link for a link and send the file to it first.");
  if (!row.receivedAt || !row.storageKey) throw new ServiceError("invalid", "Nothing has been sent to that upload link yet: send the file to its upload_url first.");
  if (row.expiresAt.getTime() <= Date.now()) throw new ServiceError("invalid", "That upload has expired. Ask upload_link for a new link and send the file again.");
  const bytes = await getObject(row.storageKey);
  if (!bytes) throw new ServiceError("invalid", "That upload's file is missing. Ask upload_link for a new link and send it again.");
  const key = row.storageKey;
  return {
    bytes,
    mime: row.contentType ?? "",
    done: async () => {
      await db.delete(agentLinks).where(eq(agentLinks.id, row.id));
      await deleteObject(key);
    },
  };
}

export async function createPreviewLink(keyId: string, pageId: string, draft: boolean): Promise<{ preview_url: string; expires_at: string }> {
  const token = newToken();
  const expiresAt = minutesOn(PREVIEW_LINK_MINUTES);
  await db.insert(agentLinks).values({ purpose: "preview", tokenHash: hash(token), keyId, pageId, draft, expiresAt });
  return { preview_url: `${baseUrl()}/agent-preview/${token}`, expires_at: expiresAt.toISOString() };
}

/** The page a preview link shows, or null when the link is dead. */
export async function previewTarget(token: string): Promise<{ pageId: string; draft: boolean } | null> {
  const link = await liveLink(token, "preview");
  return link?.pageId ? { pageId: link.pageId, draft: link.draft === true } : null;
}

/** The nightly housekeeping: expired links go, and any bytes still waiting. */
export async function pruneAgentLinks(): Promise<number> {
  const gone = await db
    .delete(agentLinks)
    .where(or(lt(agentLinks.expiresAt, sql`now()`)))
    .returning({ storageKey: agentLinks.storageKey });
  for (const g of gone) if (g.storageKey) await deleteObject(g.storageKey);
  return gone.length;
}

/** What a preview link shows: the page's draft or what the site shows, by its
 *  address. Null when the link is dead, the page has gone, or (live) it is not
 *  on the site. Its pictures are drawn from the link's own address
 *  (`previewImage`), so they show while the site is Signed-in only. */
export async function previewPage(token: string): Promise<{ page: import("../lib/site-blocks.js").SitePageContent; slug: string; draft: boolean } | null> {
  const found = await previewContent(token);
  if (!found) return null;
  const { parsePageContent } = await import("../lib/site-blocks.js");
  const drawn = JSON.stringify(found.content).replace(PAGE_IMAGE, (_m, id: string) => `/agent-preview/${token}/image/${id}`);
  return { page: parsePageContent(JSON.parse(drawn)), slug: found.slug, draft: found.draft };
}

/** A picture's address in stored page content (services/site-media.ts `imageUrl`). */
const PAGE_IMAGE = /\/api\/website\/image\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

async function previewContent(token: string): Promise<{ content: unknown; slug: string; draft: boolean } | null> {
  const target = await previewTarget(token);
  if (!target) return null;
  const { sitePages } = await import("../db/schema/index.js");
  const [row] = await db.select({ slug: sitePages.slug, draft: sitePages.draft, published: sitePages.published }).from(sitePages).where(eq(sitePages.id, target.pageId)).limit(1);
  if (!row) return null;
  const content = target.draft ? row.draft : row.published;
  return content ? { content, slug: row.slug, draft: target.draft } : null;
}

/**
 * A picture on a preview link's page, served under the link: only a picture
 * that page shows, and never a members-only one (the document route's to
 * answer, signed in). Null for anything else.
 */
export async function previewImage(token: string, fileId: string): Promise<{ bytes: Uint8Array; contentType: string; filename: string } | null> {
  const found = await previewContent(token);
  if (!found) return null;
  const used = new Set([...JSON.stringify(found.content).matchAll(PAGE_IMAGE)].map((m) => m[1]!.toLowerCase()));
  if (!used.has(fileId.toLowerCase()) && !(await documentCoverIds(found.content)).has(fileId.toLowerCase())) return null;
  const { getFileMetaForServing } = await import("./site-media.js");
  const meta = await getFileMetaForServing(fileId);
  const { isPictureType } = await import("../lib/site-files.js");
  if (!meta || meta.membersOnly || !isPictureType(meta.contentType)) return null;
  const bytes = await getObject(meta.storageKey);
  return bytes ? { bytes, contentType: meta.contentType, filename: meta.filename } : null;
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
