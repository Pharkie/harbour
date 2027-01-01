import { createHash } from "node:crypto";

import { and, asc, eq, inArray, isNotNull, isNull, ne, notInArray, or, sql, type SQL } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { eventPeople, events, hcIssuePage, siteFiles, siteFilesBin, siteFolders, sitePages, sitePageVersions } from "../db/schema/index.js";
import {
  DOCUMENT_CATEGORIES,
  DOCUMENT_CATEGORY_LABELS,
  DOCUMENT_MAX_BYTES,
  DOCUMENT_TYPES,
  IMAGE_MAX_BYTES,
  IMAGE_MAX_PIXELS,
  IMAGE_TYPES,
  isUuid,
  type DocumentCategory,
} from "../lib/site-blocks.js";
import {
  fileKind,
  isPictureType,
  matchesFileQuery,
  mediaIdsOnPage,
  pageUsesMedia,
  sortFiles,
  type FileKind,
  type FileSort,
  type SiteFileCover,
  type SiteFileRow,
  type SiteFolderRow,
} from "../lib/site-files.js";
import { buildFolderTree, descendantFolderIds, wouldCycle, type FolderLike, type FolderNode } from "../lib/folder-tree.js";
import { bodyFolderIds } from "../lib/page-body.js";
import { recordAudit } from "./audit.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { isCurrentMember } from "./membership-check.js";
import { conferencesOnly, roleCan, SECTION_LABELS, type Level, type Section } from "../lib/capabilities.js";
import { holdsSeveralHomes, homeFolderKeys, homeLanding, managedFolderKeys } from "../lib/role-homes.js";
import { CONFERENCE_CATEGORY } from "../lib/event-comp.js";
import { assertEventsChange, assertEventsReach } from "./event-access.js";
import { isOle, isPdf, isZip } from "../lib/file-signatures.js";
import { slugify } from "../lib/slug.js";
import { downscaleImage, readDimensions } from "./image.js";
import { deleteObject, getObject, putObject } from "./storage.js";

// ONE LIBRARY. The Website section's files (the pictures on its pages and the
// documents it publishes) in one table, with folders the Society owns.
//
// It sits on the storage service the journal galleys and event attachments
// use, so there is one place that knows about R2-or-local.
//
// Pictures are not a separate kind of thing here; they are files that get extra
// handling on the way in (a pixel cap, a downscale, dimensions, alt text)
// because they are the ones that can be 30,000px wide or ship undescribed.

/** Content images are never shown wider than the prose column (~760px); 1600
 *  covers that at 2× for a high-density screen and nothing beyond it is doing
 *  any work. The re-encode also strips EXIF, which can carry a location. */
const IMAGE_MAX_WIDTH = 1600;

/**
 * The same file twice is one file. Keyed on the BYTES: two different policies
 * can both arrive as "policy.pdf" and both are legitimate, while the same
 * policy under two names is still one document — a filename check catches the
 * wrong one of those and misses the other.
 */
const hashOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

// The accepted types and size caps live in lib/site-blocks.ts, so the screen
// that states them and the service that enforces them cannot drift apart.

/**
 * The mime type on an upload is the BROWSER'S claim, not a fact about the
 * bytes — so a document is also checked against its format's signature before
 * it is stored and served under that type. Images need no equivalent: they are
 * DECODED on the way in, which is a stronger test than any header. CSV is
 * plain text and has no signature, so it has no entry.
 */
const DOCUMENT_SIGNATURES: Record<string, (b: Uint8Array) => boolean> = {
  pdf: isPdf,
  doc: isOle,
  xls: isOle,
  docx: isZip,
  xlsx: isZip,
};

export type SiteFile = SiteFileRow;
export type SiteFolder = SiteFolderRow;

/** The public URL for a stored file. One function, so a route rename can't
 *  leave half the site pointing at the old path.
 *
 *  🛑 BOTH OF THESE ARE INSIDE STORED PAGE CONTENT and are linked from live
 *  pages, so neither may move. They are two names for one route: the serving
 *  handler looks a file up by id and does not care which word the address
 *  used. Pictures keep `image` because that is what page bodies say. */
export const imageUrl = (id: string): string => `/api/website/image/${id}`;
export const documentUrl = (id: string): string => `/api/website/document/${id}`;
const fileUrl = (contentType: string, id: string): string => (isPictureType(contentType) ? imageUrl(id) : documentUrl(id));

/** A first guess at a name, from the file the person chose: drop the extension
 *  and turn separators into spaces. Deliberately dumb — it is a starting point
 *  the editor can overwrite, not an attempt to understand "IMG_4821". */
export function titleFromFilename(filename: string): string {
  const base = filename.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
  return base || filename;
}

/** The file's name on disk, from the name the Society gave it. */
export const filenameFor = (title: string, ext: string): string => `${slugify(title, "file")}.${ext}`;

const extensionOf = (filename: string): string => filename.split(".").pop()?.toLowerCase() ?? "";

/**
 * Rename a stored object. There is no rename primitive in R2 or on the volume,
 * so this is a copy and a delete — in that order, and the caller updates the row
 * BETWEEN them. A failure part-way leaves an orphaned copy, which costs a few
 * kilobytes; the other order would leave a row pointing at a file that is gone,
 * which is a broken picture on a live page.
 */
async function moveObject(fromKey: string, toKey: string, contentType: string): Promise<boolean> {
  if (fromKey === toKey) return true;
  const bytes = await getObject(fromKey);
  if (!bytes) return false;
  return putObject(toKey, bytes, contentType);
}

/** Keep a renamed object in the directory its row already points at. Older
 *  rows live under `website/images/` and `website/documents/`, not `website/files/`. */
const keyBeside = (existingKey: string, filename: string): string => existingKey.replace(/[^/]*$/, filename);

/**
 * Resolve the covers for a batch of rows in ONE query.
 *
 * A cover can live in a different folder from the file it belongs to — the
 * pictures are in the library, the issues are in Back issues — so the covers
 * cannot be assumed to be among the rows already fetched, and a listing filtered
 * to one folder will usually not contain any of them.
 *
 * Returns a map keyed by the OWNING file's id, so a caller reads it the same way
 * it reads `folderName`. A cover id that no longer resolves is simply absent,
 * which lands the owner on the no-cover path rather than on a broken image.
 */
async function coversFor(rows: { id: string; coverFileId: string | null }[]): Promise<Map<string, SiteFileCover>> {
  const wanted = [...new Set(rows.map((r) => r.coverFileId).filter((v): v is string => !!v))];
  if (!wanted.length) return new Map();
  const pictures = await db
    .select({ id: siteFiles.id, contentType: siteFiles.contentType, alt: siteFiles.alt, width: siteFiles.width, height: siteFiles.height })
    .from(siteFiles)
    .where(inArray(siteFiles.id, wanted));
  const byId = new Map(
    pictures.map((p) => [p.id, { id: p.id, url: fileUrl(p.contentType, p.id), alt: p.alt, width: p.width, height: p.height } satisfies SiteFileCover]),
  );
  const out = new Map<string, SiteFileCover>();
  for (const r of rows) {
    const cover = r.coverFileId ? byId.get(r.coverFileId) : undefined;
    if (cover) out.set(r.id, cover);
  }
  return out;
}

const toFile = (
  r: typeof siteFiles.$inferSelect,
  usedOn: string[] = [],
  folderName: string | null = null,
  cover: SiteFileCover | null = null,
): SiteFile => ({
  id: r.id,
  url: fileUrl(r.contentType, r.id),
  folderId: r.folderId,
  folderName,
  cover,
  title: r.title,
  filename: r.filename,
  // Null means "it was never renamed", which is more useful to show than the
  // same string twice.
  originalFilename: r.originalFilename && r.originalFilename !== r.filename ? r.originalFilename : null,
  contentType: r.contentType,
  kind: fileKind(r.contentType),
  format: extensionOf(r.filename),
  sizeBytes: r.sizeBytes,
  alt: r.alt,
  width: r.width,
  height: r.height,
  year: r.year,
  sortOrder: r.sortOrder,
  createdAt: r.createdAt.toISOString(),
  usedOn,
});

const toFolder = (r: typeof siteFolders.$inferSelect, fileCount = 0, membersOnlyInherited = false): SiteFolder => ({
  id: r.id,
  name: r.name,
  parentId: r.parentId,
  sortOrder: r.sortOrder,
  fileCount,
  membersOnly: r.membersOnly,
  membersOnlyInherited,
  system: r.systemKey !== null,
});

/**
 * 🛑 A SYSTEM FOLDER IS NOT THE SOCIETY'S TO ALTER. The Journal folder is
 * looked up by `system_key`; the Circular's two by their pinned ids. Renaming,
 * moving or deleting one would break what relies on it. Refused for everyone,
 * a superadmin too.
 */
const assertNotSystem = (row: { systemKey: string | null }): void => {
  if (row.systemKey) throw new ServiceError("invalid", "Harbour needs this folder where it is, so it can't be renamed, moved or deleted.");
};

// ── Folders ─────────────────────────────────────────────────────────────────

/**
 * 🛑 EVERY FOLDER A MEMBERS-ONLY SWITCH COVERS — the one it is set on, and
 * everything filed underneath it.
 *
 * Inheritance is resolved here rather than stored, because storing it means
 * keeping copies correct through every move: drag a folder into a protected one
 * and a stored flag is silently stale, which is the failure this whole idea
 * exists to prevent. A walk over a table small enough to read whole costs
 * nothing by comparison.
 *
 * The direction matters. A documents list RECURSES into subfolders, so without
 * this a member tidying the archive into "2012–2019" would publish half of it —
 * no error, no visible change, thirteen years of a paid magazine quietly open.
 * Protection therefore only ever widens as you go down; a subfolder cannot opt
 * its own contents back out.
 */
export async function membersOnlyFolderIds(from: DbOrTx = db): Promise<Set<string>> {
  const rows = await from.select({ id: siteFolders.id, parentId: siteFolders.parentId, membersOnly: siteFolders.membersOnly }).from(siteFolders);
  const covered = new Set<string>();
  for (const row of rows) {
    if (covered.has(row.id)) continue;
    // Walk UP to a switch. `seen` is the cycle guard: the service refuses to
    // create one, but a raw SQL edit on the box could, and an unguarded walk
    // would hang the request rather than fail it.
    const path: string[] = [];
    const seen = new Set<string>();
    let node: (typeof rows)[number] | undefined = row;
    while (node && !seen.has(node.id)) {
      seen.add(node.id);
      path.push(node.id);
      if (node.membersOnly || covered.has(node.id)) {
        for (const id of path) covered.add(id);
        break;
      }
      node = node.parentId ? rows.find((r) => r.id === node!.parentId) : undefined;
    }
  }
  return covered;
}

/** Folders in the order the Society put them in, with how much is in each. */
export async function listFolders(actor: Actor): Promise<SiteFolder[]> {
  assertSection(actor, "website", "read");
  return listFoldersInternal();
}

async function listFoldersInternal(): Promise<SiteFolder[]> {
  const [folders, counts, covered] = await Promise.all([
    db.select().from(siteFolders).orderBy(asc(siteFolders.sortOrder), asc(siteFolders.name)),
    db
      .select({ folderId: siteFiles.folderId, n: sql<number>`count(*)::int` })
      .from(siteFiles)
      .groupBy(siteFiles.folderId),
    membersOnlyFolderIds(),
  ]);
  const byId = new Map(counts.map((c) => [c.folderId, c.n]));
  // Inherited means covered by something ABOVE, so a folder carrying its own
  // switch does not also report inheriting one.
  return folders.map((f) => toFolder(f, byId.get(f.id) ?? 0, covered.has(f.id) && !f.membersOnly));
}

const cleanFolderName = (name: string): string => {
  const trimmed = name.trim().replace(/\s+/g, " ");
  if (!trimmed) throw new ServiceError("invalid", "Give the folder a name");
  return trimmed.slice(0, 100);
};

/** The folder a new sibling joins, resolved to a real row or the root. */
const parentOrRoot = (rows: (typeof siteFolders.$inferSelect)[], parentId: string | null | undefined): string | null => {
  if (parentId === undefined || parentId === null) return null;
  if (!isUuid(parentId) || !rows.some((f) => f.id === parentId)) {
    throw new ServiceError("not_found", "That folder no longer exists");
  }
  return parentId;
};

/** Two siblings called "Policies" is a filing system nobody can use. Compared
 *  case-insensitively, because "policies" and "Policies" are the same folder to
 *  everyone except a database. Scoped to SIBLINGS: "2024" under Accounts and
 *  "2024" under Minutes are different folders, told apart by their path. */
const assertSiblingNameFree = (rows: (typeof siteFolders.$inferSelect)[], name: string, parentId: string | null, exceptId?: string): void => {
  const clash = rows.some(
    (f) => f.id !== exceptId && (f.parentId ?? null) === parentId && f.name.toLowerCase() === name.toLowerCase(),
  );
  if (clash) throw new ServiceError("invalid", `There is already a folder called "${name}" here`);
};

export async function createFolder(actor: Actor, input: { name: string; parentId?: string | null }): Promise<SiteFolder> {
  assertSection(actor, "website", "write");
  const name = cleanFolderName(input.name);
  const existing = await db.select().from(siteFolders);
  const parentId = parentOrRoot(existing, input.parentId);
  assertSiblingNameFree(existing, name, parentId);
  const sortOrder = existing.filter((f) => (f.parentId ?? null) === parentId).reduce((max, f) => Math.max(max, f.sortOrder), -1) + 1;
  const [row] = await db.insert(siteFolders).values({ name, parentId, sortOrder }).returning();
  await recordAudit({ actor, action: "website.folder_created", subjectLabel: name, detail: { folderId: row!.id, parentId } });
  return toFolder(row!);
}

export async function renameFolder(actor: Actor, id: string, input: { name: string }): Promise<SiteFolder> {
  assertSection(actor, "website", "write");
  const name = cleanFolderName(input.name);
  const rows = await db.select().from(siteFolders);
  const existing = rows.find((f) => f.id === id);
  if (!existing) throw new ServiceError("not_found", "That folder no longer exists");
  assertNotSystem(existing);
  assertSiblingNameFree(rows, name, existing.parentId ?? null, id);
  const [row] = await db.update(siteFolders).set({ name, updatedAt: new Date() }).where(eq(siteFolders.id, id)).returning();
  // A person's rename stays off the trail (above); a key's goes on it.
  if (actor?.viaKey) await recordAudit({ actor, action: "website.folder_changed", subjectLabel: name, detail: { folderId: id, from: existing.name } });
  return toFolder(row!);
}

/**
 * Turn the members-only switch on or off for one folder.
 *
 * AUDITED, unlike a rename, because this is the act that decides whether
 * thirteen years of the members' magazine is public. A rename is visible on the
 * page the next time anybody looks; this changes who may read the files and
 * shows nothing at all on the folder's own listing.
 */
export async function setFolderMembersOnly(actor: Actor, id: string, membersOnly: boolean): Promise<SiteFolder> {
  assertSection(actor, "website", "write");
  const [existing] = await db.select().from(siteFolders).where(eq(siteFolders.id, id)).limit(1);
  if (!existing) throw new ServiceError("not_found", "That folder no longer exists");
  const [row] = await db.update(siteFolders).set({ membersOnly, updatedAt: new Date() }).where(eq(siteFolders.id, id)).returning();
  await recordAudit({
    actor,
    action: membersOnly ? "website.folder_members_only_on" : "website.folder_members_only_off",
    subjectLabel: existing.name,
    detail: { folderId: id },
  });
  const covered = await membersOnlyFolderIds();
  return toFolder(row!, 0, covered.has(id) && !row!.membersOnly);
}

/**
 * Move a folder one place up or down AMONG ITS SIBLINGS. Swapping with the
 * neighbour rather than setting an absolute position: two staff reordering at
 * once can't then land on the same number, and the caller does not have to know
 * the whole list.
 */
export async function moveFolder(actor: Actor, id: string, direction: "up" | "down"): Promise<SiteFolder[]> {
  assertSection(actor, "website", "write");
  const rows = await db.select().from(siteFolders).orderBy(asc(siteFolders.sortOrder), asc(siteFolders.name));
  const moving = rows.find((f) => f.id === id);
  if (!moving) throw new ServiceError("not_found", "That folder no longer exists");
  const siblings = rows.filter((f) => (f.parentId ?? null) === (moving.parentId ?? null));
  const at = siblings.findIndex((f) => f.id === id);
  const swapWith = direction === "up" ? at - 1 : at + 1;
  if (swapWith < 0 || swapWith >= siblings.length) return listFoldersInternal();

  // The sibling group is rewritten as a dense 0..n-1 sequence: the seeded rows
  // all shared a sort order in some databases, and swapping two equal numbers
  // is a no-op that looks like a broken button.
  const reordered = [...siblings];
  [reordered[at], reordered[swapWith]] = [reordered[swapWith]!, reordered[at]!];
  await db.transaction(async (tx) => {
    for (const [i, f] of reordered.entries()) {
      if (f.sortOrder !== i) await tx.update(siteFolders).set({ sortOrder: i }).where(eq(siteFolders.id, f.id));
    }
  });
  if (actor?.viaKey) await recordAudit({ actor, action: "website.folder_changed", subjectLabel: moving.name, detail: { folderId: id, moved: direction } });
  return listFoldersInternal();
}

/**
 * Put a folder inside another folder, or at the top level (`parentId: null`).
 * The one rule is that the tree cannot eat its own tail: a folder can't go
 * inside itself or inside anything that is already inside it.
 */
export async function moveFolderTo(actor: Actor, id: string, parentId: string | null): Promise<SiteFolder[]> {
  assertSection(actor, "website", "write");
  const rows = await db.select().from(siteFolders);
  const moving = rows.find((f) => f.id === id);
  if (!moving) throw new ServiceError("not_found", "That folder no longer exists");
  assertNotSystem(moving);
  const target = parentOrRoot(rows, parentId);
  if ((moving.parentId ?? null) === target) return listFoldersInternal();
  const lists = (await siteUsage()).folderLists.get(id) ?? [];
  if (lists.length) throw new ServiceError("invalid", `A Document list shows that folder on ${lists.join(", ")}. Take it off ${lists.length === 1 ? "that page" : "those pages"} first.`);
  if (wouldCycle(rows, id, target)) throw new ServiceError("invalid", "A folder can't go inside itself");
  assertSiblingNameFree(rows, moving.name, target, id);
  const sortOrder = rows.filter((f) => f.id !== id && (f.parentId ?? null) === target).reduce((max, f) => Math.max(max, f.sortOrder), -1) + 1;
  await db.update(siteFolders).set({ parentId: target, sortOrder, updatedAt: new Date() }).where(eq(siteFolders.id, id));
  if (actor?.viaKey) await recordAudit({ actor, action: "website.folder_changed", subjectLabel: moving.name, detail: { folderId: id, parentId: target } });
  return listFoldersInternal();
}

/**
 * Delete a folder. EVERYTHING IN IT SURVIVES: its files and its subfolders move
 * to the folder it was in — to the top level, files unfiled, when it was a top-
 * level folder — rather than being destroyed along with the label somebody
 * happened to put on them. That is the whole reason deleting a folder can be a
 * one-step act while deleting a file cannot.
 */
/**
 * The folder `deleteFolder` may delete, with the whole tree, or its refusal.
 * A folder a page's Document list names is refused: the list names it by id,
 * so the page would show nothing. So is one holding a folder whose name its
 * new neighbours already have, the rule every other folder act keeps.
 * Exported for a key's held delete, whose pre-hold check is this
 * (services/agent-website-files.ts). NO ACTOR: read after the caller's check.
 */
export async function deletableFolder(id: string): Promise<{ row: typeof siteFolders.$inferSelect; rows: (typeof siteFolders.$inferSelect)[] }> {
  const rows = await db.select().from(siteFolders);
  const row = rows.find((f) => f.id === id);
  if (!row) throw new ServiceError("not_found", "That folder no longer exists");
  assertNotSystem(row);
  const lists = (await siteUsage()).folderLists.get(id) ?? [];
  if (lists.length) throw new ServiceError("invalid", `A Document list shows that folder on ${lists.join(", ")}. Take it off ${lists.length === 1 ? "that page" : "those pages"} first.`);
  const others = rows.filter((f) => f.id !== id);
  for (const kid of rows.filter((f) => f.parentId === id)) {
    try {
      assertSiblingNameFree(others, kid.name, row.parentId ?? null, kid.id);
    } catch {
      throw new ServiceError("invalid", `The folder "${kid.name}" in it would sit beside another called "${kid.name}". Rename one first.`);
    }
  }
  return { row, rows };
}

export async function deleteFolder(actor: Actor, id: string): Promise<{ files: number; folders: number }> {
  assertSection(actor, "website", "write");
  const { row, rows } = await deletableFolder(id);
  const folders = rows.filter((f) => f.parentId === id).length;
  const [count] = await db.select({ n: sql<number>`count(*)::int` }).from(siteFiles).where(eq(siteFiles.folderId, id));
  const files = count?.n ?? 0;
  await db.transaction(async (tx) => {
    await tx.update(siteFolders).set({ parentId: row.parentId ?? null, updatedAt: new Date() }).where(eq(siteFolders.parentId, id));
    await tx.update(siteFiles).set({ folderId: row.parentId ?? null, updatedAt: new Date() }).where(eq(siteFiles.folderId, id));
    await tx.delete(siteFolders).where(eq(siteFolders.id, id));
  });
  await recordAudit({ actor, action: "website.folder_deleted", subjectLabel: row.name, detail: { folderId: id, files, folders } });
  return { files, folders };
}

/** Find or create a TOP-LEVEL folder by name. For the importers and the seed,
 *  which know a folder by what it is called and must not mint a second one on a
 *  re-run. Root-scoped on both halves, so a folder the Society has since nested
 *  somewhere cannot be what an importer files into. */
export async function ensureFolder(actor: Actor, name: string): Promise<SiteFolder> {
  assertSection(actor, "website", "write");
  return ensureFolderInternal(actor, name);
}

async function ensureFolderInternal(actor: Actor, name: string): Promise<SiteFolder> {
  const wanted = cleanFolderName(name);
  const rows = await db.select().from(siteFolders);
  const found = rows.find((f) => f.parentId === null && f.name.toLowerCase() === wanted.toLowerCase());
  if (found) return toFolder(found);
  const sortOrder = rows.filter((f) => f.parentId === null).reduce((max, f) => Math.max(max, f.sortOrder), -1) + 1;
  const [row] = await db.insert(siteFolders).values({ name: wanted, parentId: null, sortOrder }).returning();
  await recordAudit({ actor, action: "website.folder_created", subjectLabel: wanted, detail: { folderId: row!.id, parentId: null } });
  return toFolder(row!);
}

/**
 * The folder an IMPORTER needs: found by its pinned id, created with that id if
 * it is not there, and never renamed if it is.
 *
 * 🛑 BY ID, NOT BY NAME, which is what separates this from `ensureFolder`. The
 * newsletter page names its folder by uuid, so an import matching on
 * "Back issues" would create a SECOND folder once the Society renamed the first,
 * and the page would list the empty original while the magazine sat in the
 * other. Silently: a documents list with nothing in it renders nothing at all.
 *
 * The protection is applied on CREATE only, for the same reason the name is:
 * the Society owns this folder once it exists, and an importer that reasserted
 * `members_only` every run would quietly undo a decision they had made.
 */
export async function ensureFolderById(actor: Actor, input: { id: string; name: string; membersOnly?: boolean; systemKey?: string }): Promise<SiteFolder> {
  assertSection(actor, "website", "write");
  if (!isUuid(input.id)) throw new ServiceError("invalid", "That is not a folder id");
  const [found] = await db.select().from(siteFolders).where(eq(siteFolders.id, input.id)).limit(1);
  if (found) {
    // A folder made before it had a key gets it now, once.
    if (input.systemKey && !found.systemKey) {
      const [keyed] = await db.update(siteFolders).set({ systemKey: input.systemKey }).where(eq(siteFolders.id, input.id)).returning();
      return toFolder(keyed!);
    }
    return toFolder(found);
  }
  const name = cleanFolderName(input.name);
  const rows = await db.select().from(siteFolders);
  const sortOrder = rows.filter((f) => f.parentId === null).reduce((max, f) => Math.max(max, f.sortOrder), -1) + 1;
  const [row] = await db
    .insert(siteFolders)
    .values({ id: input.id, name, parentId: null, sortOrder, membersOnly: input.membersOnly ?? false, systemKey: input.systemKey ?? null })
    .returning();
  await recordAudit({ actor, action: "website.folder_created", subjectLabel: name, detail: { folderId: row!.id, parentId: null } });
  return toFolder(row!);
}

// ── Files ───────────────────────────────────────────────────────────────────

export type FileFilter = {
  /** A folder id, or "unfiled" for the ones in no folder. Absent = all. */
  folderId?: string | "unfiled";
  query?: string;
  kinds?: FileKind[];
  sort?: FileSort;
};

/**
 * The library, with the pages each file appears on.
 *
 * The usage half is one scan of `site_pages` for the whole list rather than a
 * query per file: the Files screen shows it on every row, and the alternative
 * is 300 identical page scans on one screen.
 */
export async function listFiles(actor: Actor, filter: FileFilter = {}): Promise<SiteFile[]> {
  assertSection(actor, "website", "read");
  return fetchFiles(filter, (await siteUsage()).usedOn);
}

async function systemFolderId(key: string): Promise<string | null> {
  const [row] = await db.select({ id: siteFolders.id }).from(siteFolders).where(eq(siteFolders.systemKey, key)).limit(1);
  return row?.id ?? null;
}

/** The folders a role works in as its home (lib/role-homes.ts), by system key. Empty for a role with none. */
async function homeFolderIds(actor: Actor, manage = false): Promise<string[]> {
  const keys = manage ? managedFolderKeys(actor) : homeFolderKeys(actor);
  if (!keys.length) return [];
  const rows = await db.select({ id: siteFolders.id }).from(siteFolders).where(inArray(siteFolders.systemKey, keys));
  return rows.map((r) => r.id);
}

/**
 * 🛑 THE LIBRARY'S DOOR FOR A ROLE WITH A HOME: LIST IT AND ADD TO IT, AND
 * CHANGE ONLY WHAT IS IN ITS OWN FOLDERS. A Journal admin edits the journal's
 * own pages and the Circular editor the Circular's (services/site-pages.ts
 * `assertPageAccess`), whose image and document pickers read this library, so
 * a role with a home reaches it (ruling of 28 Nov), but narrowly: they SEE
 * every file the public can see plus everything in their home folders
 * (members-only included), and nothing else. Their uploads land in a home
 * folder; a folder they name that is not one of them is refused, because a
 * folder can be a page's Document list. Renaming a FILE, replacing it and
 * deleting it work only inside the home folders (`assertInHome`); filing,
 * folders and moving stay behind `assertSection(.., "website", "write")`.
 * ONE rule for every role: the table is lib/role-homes.ts.
 */
function assertLibraryReach(actor: Actor, level: Level): void {
  if (homeFolderKeys(actor).length) return;
  assertSection(actor, "website", level);
}

/** The home folders and every folder under them: what a role with a home sees even if members-only. */
async function homeSubtree(actor: Actor): Promise<Set<string>> {
  const homes = await homeFolderIds(actor);
  if (!homes.length) return new Set();
  const rows = await db.select().from(siteFolders);
  return new Set([...homes, ...homes.flatMap((h) => [...descendantFolderIds(rows, h)])]);
}

/** True when the actor reaches the library only through a home: no Website access. */
const viaHomeOnly = (actor: Actor): boolean => !roleCan(actor, "website", "read");

/**
 * A change to ONE FILE: Website's, or a role that manages its home's files, inside
 * those folders (not the Journal admin, who only adds to the Journal's).
 * The refusal is Website's, so it never says whether the file exists.
 */
async function assertInHome(actor: Actor, folderId: string | null): Promise<void> {
  if (roleCan(actor, "website", "write")) return;
  if (folderId && (await homeFolderIds(actor, true)).includes(folderId)) return;
  // Not Website's, and not in a folder it manages: the refusal is Website's.
  assertSection(actor, "website", "write");
}

/** The upload's door, for the route to ask before it reads the body. */
export function assertLibraryUpload(actor: Actor): void {
  assertLibraryReach(actor, "write");
}

/**
 * The Files screen's read: the library, and for each file the pages whose
 * Document list shows it — the lists that deleting it takes it off, which the
 * delete confirmation names. One scan of the site serves both halves.
 */
export async function listFilesWithLists(actor: Actor, filter: FileFilter = {}): Promise<{ files: SiteFile[]; listedOn: Record<string, string[]> }> {
  assertLibraryReach(actor, "read");
  const usage = await siteUsage();
  let files = await fetchFiles(filter, usage.usedOn);
  if (viaHomeOnly(actor)) {
    const [hidden, own] = await Promise.all([membersOnlyFolderIds(), homeSubtree(actor)]);
    files = files.filter((f) => !f.folderId || own.has(f.folderId) || !hidden.has(f.folderId));
  }
  const seen = new Set(files.map((f) => f.id));
  return { files, listedOn: Object.fromEntries([...usage.fileLists].filter(([id]) => seen.has(id))) };
}

/** Folders, and for each the pages whose Document list names it: the lists
 *  deleting that folder empties. */
export async function listFoldersWithLists(actor: Actor): Promise<{ folders: SiteFolder[]; listedOn: Record<string, string[]> }> {
  assertLibraryReach(actor, "read");
  const [all, usage] = await Promise.all([listFoldersInternal(), siteUsage()]);
  const hidden = viaHomeOnly(actor) ? await membersOnlyFolderIds() : new Set<string>();
  const own = hidden.size ? await homeSubtree(actor) : new Set<string>();
  const folders = all.filter((f) => own.has(f.id) || !hidden.has(f.id));
  const seen = new Set(folders.map((f) => f.id));
  return { folders, listedOn: Object.fromEntries([...usage.folderLists].filter(([id]) => seen.has(id))) };
}

/** The whole library and where the site shows it, for a held change's card
 *  (services/agent-website.ts). NO ACTOR, like `pagesUnderPage`: read after
 *  the caller's own check. */
export async function libraryWithLists(): Promise<{ files: SiteFile[]; folders: SiteFolder[]; fileLists: Record<string, string[]>; folderLists: Record<string, string[]> }> {
  const [folders, usage] = await Promise.all([listFoldersInternal(), siteUsage()]);
  return { files: await fetchFiles({}, usage.usedOn), folders, fileLists: Object.fromEntries(usage.fileLists), folderLists: Object.fromEntries(usage.folderLists) };
}

async function fetchFiles(filter: FileFilter, usage: Map<string, string[]> | null): Promise<SiteFile[]> {
  const where =
    filter.folderId === undefined ? undefined : filter.folderId === "unfiled" ? isNull(siteFiles.folderId) : eq(siteFiles.folderId, filter.folderId);
  const [rows, folders] = await Promise.all([db.select().from(siteFiles).where(where), db.select().from(siteFolders)]);
  const folderName = new Map(folders.map((f) => [f.id, f.name]));
  const covers = await coversFor(rows);
  const list = rows
    .map((r) => toFile(r, usage?.get(r.id) ?? [], r.folderId ? (folderName.get(r.folderId) ?? null) : null, covers.get(r.id) ?? null))
    .filter((f) => (!filter.kinds?.length || filter.kinds.includes(f.kind)) && matchesFileQuery(f, filter.query ?? ""));
  return sortFiles(list, filter.sort ?? "name");
}

type SiteUsage = {
  /** Every address that shows each file, keyed by file id: placed in a page,
   *  shown by a page's Document list, or on an event. */
  usedOn: Map<string, string[]>;
  /** The Document-list half of `usedOn` alone, keyed by file id. */
  fileLists: Map<string, string[]>;
  /** The pages whose Document list names each folder, keyed by folder id. */
  folderLists: Map<string, string[]>;
};

/**
 * 🛑 WHERE THE LIBRARY SHOWS, in one pass over the site. A file is on a page in
 * two ways: PLACED (a picture or a linked file, a URL in the body) or LISTED (in
 * a folder a Document list on the page shows). Counting only the first called
 * every policy and set of accounts "Not used", the screen's cleanup view.
 *
 * A list shows what `listPublicFolders` shows: the documents in its folder and
 * in every folder under it, never a picture, each with its cover. The covers
 * are on the page too, so they count as used there.
 *
 * Drafts count, as they do for placed files: a list in an unpublished draft is
 * a list the day somebody publishes it.
 */
async function siteUsage(): Promise<SiteUsage> {
  const [pages, eventRows, folders, filed] = await Promise.all([
    db.select({ slug: sitePages.slug, draft: sitePages.draft, published: sitePages.published }).from(sitePages),
    eventPictures(),
    db.select({ id: siteFolders.id, name: siteFolders.name, parentId: siteFolders.parentId, sortOrder: siteFolders.sortOrder }).from(siteFolders),
    db
      .select({ id: siteFiles.id, folderId: siteFiles.folderId, contentType: siteFiles.contentType, coverFileId: siteFiles.coverFileId })
      .from(siteFiles)
      .where(isNotNull(siteFiles.folderId)),
  ]);
  const usedOn = new Map<string, string[]>();
  const fileLists = new Map<string, string[]>();
  const folderLists = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, id: string, at: string): void => {
    const seen = map.get(id) ?? [];
    if (!seen.includes(at)) map.set(id, [...seen, at]);
  };

  const known = new Set(folders.map((f) => f.id));
  const filesIn = new Map<string, typeof filed>();
  for (const f of filed) filesIn.set(f.folderId!, [...(filesIn.get(f.folderId!) ?? []), f]);

  for (const page of pages) {
    const at = `/${page.slug}`;
    for (const id of new Set([...mediaIdsOnPage(page.draft), ...mediaIdsOnPage(page.published)])) add(usedOn, id, at);

    const listed = new Set([...bodyFolderIds(page.draft.body ?? ""), ...bodyFolderIds(page.published?.body ?? "")]);
    for (const folderId of listed) {
      if (!known.has(folderId)) continue;
      add(folderLists, folderId, at);
      for (const inFolder of [folderId, ...descendantFolderIds(folders, folderId)]) {
        for (const file of filesIn.get(inFolder) ?? []) {
          if (isPictureType(file.contentType)) continue;
          add(usedOn, file.id, at);
          add(fileLists, file.id, at);
          if (file.coverFileId) add(usedOn, file.coverFileId, at);
        }
      }
    }
  }
  for (const ev of eventRows) for (const id of ev.pictures) add(usedOn, id, `/events/${ev.slug}`);
  return { usedOn, fileLists, folderLists };
}

/**
 * 🛑 AN EVENT IS THE SECOND THING THAT PUTS A PICTURE ON A PUBLIC PAGE: its
 * promotional image and its guest speakers' headshots, those with a person on
 * their row of the people list (`event_people.image_id`) and the free text's
 * inside `events.speakers`. Without this scan the Files screen would say a
 * headshot is used nowhere, and `deleteFile` would agree and delete it.
 *
 * The promotional image and a row's headshot carry a foreign key, but ON
 * DELETE SET NULL, which blanks the picture rather than refusing; the free
 * text's live inside JSONB and have nothing but this.
 *
 * DRAFTS COUNT, deliberately. An unpublished event's address 404s for a
 * visitor, but a picture deleted out of a draft is a hole that appears the day
 * somebody publishes it. The page scan reads `draft` as well as `published`
 * for the same reason.
 */
async function eventPictures(where?: SQL, exceptPeople: string[] = []): Promise<{ slug: string; pictures: Set<string> }[]> {
  const [rows, headshots] = await Promise.all([
    db.select({ id: events.id, slug: events.slug, imageId: events.imageId, speakers: events.speakers }).from(events).where(where),
    // `exceptPeople`: people being erased, whose own entries go with them and so
    // are not a use (`headshotsOfPeople`).
    db
      .select({ eventId: eventPeople.eventId, imageId: eventPeople.imageId })
      .from(eventPeople)
      .where(and(isNotNull(eventPeople.imageId), exceptPeople.length ? notInArray(eventPeople.memberId, exceptPeople) : undefined)),
  ]);
  const onRows = new Map<string, (string | null)[]>();
  for (const h of headshots) onRows.set(h.eventId, [...(onRows.get(h.eventId) ?? []), h.imageId]);
  return rows.map((ev) => ({
    slug: ev.slug,
    pictures: new Set([ev.imageId, ...(onRows.get(ev.id) ?? []), ...(ev.speakers ?? []).map((s) => s.imageId)].filter(isUuid)),
  }));
}

export type UploadFileInput = {
  bytes: Uint8Array;
  mime: string;
  filename: string;
  title?: string;
  alt?: string;
  folderId?: string | null;
  year?: number | null;
  /**
   * Normally random. This exists for the IMPORTER alone: a page refers to a
   * picture by uuid, and the imported page content is fixed SQL, so re-running
   * the import on another database has to mint the SAME ids or every one of
   * those references dangles. See src/db/seed-site-media.ts. The HTTP route
   * builds its input field by field, so an uploader cannot choose one.
   */
  id?: string;
};

/**
 * ONE way in, branching on the mime type. A picture is downscaled, capped by
 * pixels as well as bytes, and measured; anything else is checked against the
 * list of what the Society publishes and stored as it arrived.
 */
export async function uploadFile(actor: Actor, input: UploadFileInput): Promise<SiteFile> {
  assertLibraryReach(actor, "write");
  if (!roleCan(actor, "website", "write")) {
    // A role with a home and no Website write: the file goes into one of its
    // folders. One it names must be one of them, and none named lands by what
    // the file is (the Circular's PDFs in the archive, its pictures in covers).
    const homes = await homeFolderIds(actor);
    if (input.folderId) {
      if (!homes.includes(input.folderId)) assertSection(actor, "website", "write");
      return uploadFileInternal(actor, input);
    }
    const key = homeLanding(actor, isPictureType(input.mime));
    const home = key ? await systemFolderId(key) : null;
    if (!key && holdsSeveralHomes(actor)) throw new ServiceError("invalid", "Choose the folder to upload to.");
    if (!home) throw new ServiceError("invalid", "Your folder is missing from the file library, so nothing can be uploaded to it yet.");
    return uploadFileInternal(actor, { ...input, folderId: home });
  }
  return uploadFileInternal(actor, input);
}

/** What an upload becomes before it is stored: validated, downscaled if a picture, measured. */
type PreparedUpload = { picture: boolean; bytes: Uint8Array; contentType: string; ext: string; width: number | null; height: number | null };

async function prepareUpload(input: Pick<UploadFileInput, "bytes" | "mime">): Promise<PreparedUpload> {
  const picture = isPictureType(input.mime);
  let bytes = input.bytes;
  let contentType = input.mime;
  let ext: string;
  let width: number | null = null;
  let height: number | null = null;

  if (picture) {
    if (!IMAGE_TYPES.includes(input.mime as (typeof IMAGE_TYPES)[number])) {
      throw new ServiceError("invalid", "That file isn't an image we can use (JPEG or PNG)");
    }
    if (input.bytes.byteLength > IMAGE_MAX_BYTES) throw new ServiceError("invalid", "That image is too large (15 MB maximum)");

    // Read the header BEFORE decoding: the byte cap does not bound the decode.
    const size = readDimensions(input.bytes);
    if (!size) throw new ServiceError("invalid", "We couldn't read that image");
    if (size.width * size.height > IMAGE_MAX_PIXELS) {
      throw new ServiceError("invalid", `That image is ${size.width}×${size.height}, which is far larger than any page needs. Please resize it first.`);
    }

    let shrunk;
    try {
      shrunk = await downscaleImage(input.bytes, input.mime, IMAGE_MAX_WIDTH);
    } catch {
      throw new ServiceError("invalid", "We couldn't read that image");
    }
    bytes = shrunk.bytes;
    contentType = shrunk.contentType;
    ext = shrunk.ext;
    width = shrunk.width;
    height = shrunk.height;
  } else {
    const known = DOCUMENT_TYPES[input.mime];
    if (!known) throw new ServiceError("invalid", "That file type isn't one we publish (PDF, Word, Excel or CSV)");
    if (input.bytes.byteLength > DOCUMENT_MAX_BYTES) {
      throw new ServiceError("invalid", `That file is too large (${Math.round(DOCUMENT_MAX_BYTES / 1024 / 1024)} MB maximum)`);
    }
    if (DOCUMENT_SIGNATURES[known] && !DOCUMENT_SIGNATURES[known](input.bytes)) {
      throw new ServiceError("invalid", `That file's contents don't match .${known}`);
    }
    ext = known;
  }
  return { picture, bytes, contentType, ext, width, height };
}

/**
 * An upload's checks with nothing stored: a key's dry run (`upload_file`).
 * The type, the signature, the caps, the decode, and whether the library
 * holds the same file already.
 */
export async function checkUpload(actor: Actor, input: Pick<UploadFileInput, "bytes" | "mime">): Promise<{ contentType: string; sizeBytes: number; width: number | null; height: number | null }> {
  assertLibraryReach(actor, "write");
  const prepared = await prepareUpload(input);
  const [duplicate] = await db.select({ title: siteFiles.title }).from(siteFiles).where(eq(siteFiles.contentHash, hashOf(prepared.bytes))).limit(1);
  if (duplicate) throw new ServiceError("invalid", `That file is already in the library, as "${duplicate.title}"`);
  return { contentType: prepared.contentType, sizeBytes: prepared.bytes.byteLength, width: prepared.width, height: prepared.height };
}

async function uploadFileInternal(actor: Actor, input: UploadFileInput): Promise<SiteFile> {
  // A blank title is only a mistake when somebody typed one. An upload with no
  // title at all gets a starting point from the filename.
  if (input.title !== undefined && !input.title.trim()) throw new ServiceError("invalid", "Give the file a title");
  const folderId = await resolveFolder(input.folderId);
  const { picture, bytes, contentType, ext, width, height } = await prepareUpload(input);

  // Hashed AFTER any downscale, so it is the STORED bytes that are compared —
  // the same photo re-exported at a different size is genuinely a different
  // file. One library, so the check spans everything in it.
  const contentHash = hashOf(bytes);
  const [duplicate] = await db.select().from(siteFiles).where(eq(siteFiles.contentHash, contentHash)).limit(1);
  if (duplicate) throw new ServiceError("invalid", `That file is already in the library, as "${duplicate.title}"`);

  const id = input.id ?? crypto.randomUUID();
  const title = (input.title?.trim() || titleFromFilename(input.filename)).slice(0, 200);
  const filename = filenameFor(title, ext);
  // The id stays in the key so two files can share a name without one
  // overwriting the other; the name is there so the object on the disk is the
  // one the library shows.
  const key = `website/files/${id}/${filename}`;
  if (!(await putObject(key, bytes, contentType))) throw new ServiceError("invalid", "The file couldn't be saved");

  const [row] = await db
    .insert(siteFiles)
    .values({
      id,
      folderId,
      title,
      storageKey: key,
      filename,
      originalFilename: input.filename.slice(0, 200),
      contentType,
      sizeBytes: bytes.byteLength,
      contentHash,
      alt: picture ? input.alt?.trim() || null : null,
      width,
      height,
      year: input.year ?? null,
      uploadedBy: actor?.id ?? null,
    })
    .returning();
  await recordAudit({ actor, action: "website.file_uploaded", subjectLabel: title, detail: { fileId: id, contentType } });
  await afterFileChange(row!);
  return withFolderName(row!, []);
}

/**
 * 🛑 A PDF FILED IN THE CIRCULAR'S ARCHIVE IS READ INTO THE SEARCH BY A JOB.
 * Called after every change that can put or keep a PDF there: an upload, a
 * replacement, a move. A deleted issue takes its text with it (the index
 * cascades). The job, not this request, extracts the text, which takes
 * seconds on a long issue. Nothing for any other file.
 */
export async function afterFileChange(row: { id: string; folderId: string | null; contentType: string }): Promise<void> {
  if (row.contentType !== "application/pdf") return;
  if (!row.folderId || row.folderId !== (await systemFolderId("newsletter-archive"))) {
    // Not in the archive (moved out, or never there): no text of it stays in the search.
    await db.delete(hcIssuePage).where(eq(hcIssuePage.siteFileId, row.id));
    return;
  }
  // The row is already saved, so a queue failure must not turn a saved upload
  // into an error (a retry would say "already in the library" and the issue
  // would never be indexed). Logged; the save stands.
  try {
    const { enqueueNewsletterIndex } = await import("./jobs.js");
    await enqueueNewsletterIndex(row.id);
  } catch (err) {
    console.error(`[newsletter-index] could not queue ${row.id}; run scripts/ops/index-hermeneutic-circular.ts --commit`, err);
  }
}

/**
 * Put new bytes in an existing file, keeping its id, title, cover, folder and
 * every page that shows it: the correction of a past issue's PDF or cover.
 * Website's, or a home role's inside its own folders. The new file must be the
 * same kind (a picture for a picture, a document of the same type for a
 * document), so a PDF cannot silently become a picture on a page that shows it.
 */
export async function replaceFile(actor: Actor, id: string, input: { bytes: Uint8Array; mime: string; filename: string }): Promise<SiteFile> {
  return (await replaceFileKeeping(actor, id, input)).file;
}

/**
 * `replaceFile`, saying where the old bytes went: into the bin, as an earlier
 * version of the file (services/site-file-bin.ts), so Restore and a key's
 * Undo put them back.
 */
export async function replaceFileKeeping(actor: Actor, id: string, input: { bytes: Uint8Array; mime: string; filename: string }): Promise<{ file: SiteFile; earlierVersionId: string | null }> {
  if (!isUuid(id)) {
    assertSection(actor, "website", "write");
    throw new ServiceError("not_found", "That file no longer exists");
  }
  const [existing] = await db.select().from(siteFiles).where(eq(siteFiles.id, id)).limit(1);
  await assertInHome(actor, existing?.folderId ?? null);
  if (!existing) throw new ServiceError("not_found", "That file no longer exists");
  const picture = isPictureType(input.mime);
  if (picture !== isPictureType(existing.contentType) || (!picture && input.mime !== existing.contentType)) {
    throw new ServiceError("invalid", isPictureType(existing.contentType) ? "Replace a picture with a picture" : "Replace it with a file of the same type");
  }

  const prepared = await prepareUpload(input);
  const contentHash = hashOf(prepared.bytes);
  const [duplicate] = await db.select().from(siteFiles).where(eq(siteFiles.contentHash, contentHash)).limit(1);
  if (duplicate) {
    throw new ServiceError("invalid", duplicate.id === id ? "That is the file already there" : `That file is already in the library, as "${duplicate.title}"`);
  }

  const filename = filenameFor(existing.title, prepared.ext);
  const key = `website/files/${id}/${filename}`;
  // The old bytes into the bin first: the new ones may go to the same key.
  const { binVersionRow, copyToBin } = await import("./site-file-bin.js");
  const kept = await copyToBin(existing);
  if (!(await putObject(key, prepared.bytes, prepared.contentType))) throw new ServiceError("invalid", "The file couldn't be saved");
  const [row] = await db
    .update(siteFiles)
    .set({
      storageKey: key,
      filename,
      originalFilename: input.filename.slice(0, 200),
      contentType: prepared.contentType,
      sizeBytes: prepared.bytes.byteLength,
      contentHash,
      width: prepared.width,
      height: prepared.height,
      updatedAt: new Date(),
    })
    .where(eq(siteFiles.id, id))
    .returning();
  if (kept) await binVersionRow(actor?.id ?? null, existing, kept);
  // Only once the row points at the new copy, and the bin holds the old one. See moveObject.
  if (existing.storageKey !== key) await deleteObject(existing.storageKey);
  await recordAudit({ actor, action: "website.file_changed", subjectLabel: existing.title, detail: { fileId: id, changed: ["file"], contentType: prepared.contentType, earlierVersion: kept?.binId ?? null } });
  await afterFileChange(row!);
  return { file: await withFolderName(row!, (await siteUsage()).usedOn.get(id) ?? []), earlierVersionId: kept?.binId ?? null };
}

/** One row as the API shape, with the folder's name filled in. */
async function withFolderName(row: typeof siteFiles.$inferSelect, usedOn: string[]): Promise<SiteFile> {
  const cover = (await coversFor([row])).get(row.id) ?? null;
  if (!row.folderId) return toFile(row, usedOn, null, cover);
  const [folder] = await db.select({ name: siteFolders.name }).from(siteFolders).where(eq(siteFolders.id, row.folderId)).limit(1);
  return toFile(row, usedOn, folder?.name ?? null, cover);
}

/**
 * Validate a cover before it is stored. `null` clears it.
 *
 * 🛑 THE COVER MUST BE A PICTURE. Nothing downstream re-checks this: a cover is
 * rendered as an image wherever it appears, so pointing a file at a PDF would
 * put a broken image on the archive — which is worse than the date-only row it
 * replaced. The check belongs here, once, rather than in each renderer.
 *
 * A file cannot be its own cover. Storing that is harmless in the database and
 * nonsense on screen, and it is the one self-reference the shape allows.
 */
async function resolveCover(fileId: string, coverFileId: string | null): Promise<string | null> {
  if (coverFileId === null) return null;
  if (!isUuid(coverFileId)) throw new ServiceError("invalid", "That picture no longer exists");
  if (coverFileId === fileId) throw new ServiceError("invalid", "A file can't be its own cover");
  const [cover] = await db.select({ contentType: siteFiles.contentType }).from(siteFiles).where(eq(siteFiles.id, coverFileId)).limit(1);
  if (!cover) throw new ServiceError("not_found", "That picture no longer exists");
  if (!isPictureType(cover.contentType)) throw new ServiceError("invalid", "A cover has to be a picture");
  return coverFileId;
}

/** `undefined` and `null` both mean unfiled here — "leave it alone" is the
 *  CALLER'S decision (updateFile only reaches this when folderId was sent).
 *  Anything else has to be a folder that exists, or the file vanishes from
 *  every folder view. */
async function resolveFolder(folderId: string | null | undefined): Promise<string | null> {
  if (folderId === undefined || folderId === null) return null;
  if (!isUuid(folderId)) throw new ServiceError("invalid", "That folder no longer exists");
  const [folder] = await db.select({ id: siteFolders.id }).from(siteFolders).where(eq(siteFolders.id, folderId)).limit(1);
  if (!folder) throw new ServiceError("not_found", "That folder no longer exists");
  return folder.id;
}

export type UpdateFileInput = {
  title?: string;
  alt?: string;
  year?: number | null;
  /** `null` unfiles it. Absent leaves it where it is. */
  folderId?: string | null;
  sortOrder?: number;
  /** Point this file at a cover picture, or `null` to clear it. Absent leaves
   *  the cover alone — clearing has to be asked for. */
  coverFileId?: string | null;
};

/**
 * Rename a file, describe it, date it, or move it to another folder. The BYTES
 * are never editable: replacing them would change every page the file is on
 * without saying so, and uploading a new one is the honest way to do that.
 *
 * Renaming needs no redirect and breaks nothing — files are served at
 * /api/website/…/<uuid>, so the name was never in the URL. It does rename the
 * stored object, so what is on the disk, what the library shows and what lands
 * in somebody's Downloads folder are the same string.
 */
export async function updateFile(actor: Actor, id: string, input: UpdateFileInput): Promise<SiteFile> {
  if (!isUuid(id)) {
    assertSection(actor, "website", "write");
    throw new ServiceError("not_found", "That file no longer exists");
  }
  const [existing] = await db.select().from(siteFiles).where(eq(siteFiles.id, id)).limit(1);
  await assertInHome(actor, existing?.folderId ?? null);
  if (!existing) throw new ServiceError("not_found", "That file no longer exists");
  // Filing is Website's: a home role renames, dates and covers, and never moves a file.
  if (input.folderId !== undefined) assertSection(actor, "website", "write");

  const patch: Partial<typeof siteFiles.$inferInsert> = { updatedAt: new Date() };
  let oldKey: string | null = null;

  if (input.title !== undefined) {
    const title = input.title.trim();
    if (!title) throw new ServiceError("invalid", "Give the file a name");
    patch.title = title.slice(0, 200);
    const filename = filenameFor(patch.title, extensionOf(existing.filename));
    if (filename !== existing.filename) {
      const key = keyBeside(existing.storageKey, filename);
      // Older rows share a directory: another file, or a binned one, may hold that name.
      const [held] = await db.select({ id: siteFiles.id }).from(siteFiles).where(and(eq(siteFiles.storageKey, key), ne(siteFiles.id, id))).limit(1);
      const { binHoldsKey } = await import("./site-file-bin.js");
      if (held || (await binHoldsKey(key))) throw new ServiceError("invalid", "Another file is stored under that name: give it a different one");
      if (!(await moveObject(existing.storageKey, key, existing.contentType))) {
        throw new ServiceError("invalid", "The file couldn't be renamed");
      }
      patch.filename = filename;
      patch.storageKey = key;
      oldKey = existing.storageKey;
    }
  }
  // Alt text is a picture's, and only a picture's. Silently accepting it on a
  // PDF would store a description nothing ever reads.
  if (input.alt !== undefined && isPictureType(existing.contentType)) patch.alt = input.alt.trim() || null;
  if (input.year !== undefined) patch.year = input.year;
  if (input.sortOrder !== undefined) patch.sortOrder = input.sortOrder;
  if (input.folderId !== undefined) patch.folderId = await resolveFolder(input.folderId);
  if (input.coverFileId !== undefined) {
    patch.coverFileId = await resolveCover(id, input.coverFileId);
    // A home role's cover is a picture from its own folders.
    if (patch.coverFileId && !roleCan(actor, "website", "write")) {
      const [cover] = await db.select({ folderId: siteFiles.folderId }).from(siteFiles).where(eq(siteFiles.id, patch.coverFileId)).limit(1);
      await assertInHome(actor, cover?.folderId ?? null);
    }
  }

  if (Object.keys(patch).length === 1) throw new ServiceError("invalid", "Nothing to change");

  const [row] = await db.update(siteFiles).set(patch).where(eq(siteFiles.id, id)).returning();
  // Only once the row points at the new copy. See moveObject.
  if (oldKey) await deleteObject(oldKey);
  if (patch.folderId !== undefined) await afterFileChange(row!);
  // A person's edit stays off the trail; a key's goes on it.
  if (actor?.viaKey) {
    const changed = Object.keys(patch).filter((k) => k !== "updatedAt" && k !== "storageKey" && k !== "filename");
    await recordAudit({ actor, action: "website.file_changed", subjectLabel: row!.title, detail: { fileId: id, changed } });
  }
  return withFolderName(row!, (await siteUsage()).usedOn.get(id) ?? []);
}

/** Move several files at once — the bulk half of the Files screen. One
 *  transaction, so "12 files moved" is never actually seven. */
export async function moveFiles(actor: Actor, ids: string[], folderId: string | null): Promise<number> {
  assertSection(actor, "website", "write");
  const target = await resolveFolder(folderId);
  const clean = [...new Set(ids.filter(isUuid))];
  if (!clean.length) throw new ServiceError("invalid", "Nothing to move");
  const rows = await db
    .update(siteFiles)
    .set({ folderId: target, updatedAt: new Date() })
    .where(inArray(siteFiles.id, clean))
    .returning({ id: siteFiles.id, title: siteFiles.title, folderId: siteFiles.folderId, contentType: siteFiles.contentType });
  for (const r of rows) await afterFileChange(r);
  if (actor?.viaKey) {
    for (const r of rows) await recordAudit({ actor, action: "website.file_changed", subjectLabel: r.title, detail: { fileId: r.id, changed: ["folderId"], folderId: target } });
  }
  return rows.length;
}

/**
 * The file `deleteFile` may delete, or its refusal: one no page, event or
 * document uses. Exported for a key's held delete, whose pre-hold check is
 * this (services/agent-website.ts). NO ACTOR: read after the caller's check.
 */
export async function deletableFile(id: string): Promise<typeof siteFiles.$inferSelect> {
  if (!isUuid(id)) throw new ServiceError("not_found", "That file no longer exists");
  const [row] = await db.select().from(siteFiles).where(eq(siteFiles.id, id)).limit(1);
  if (!row) throw new ServiceError("not_found", "That file no longer exists");

  // Refuse rather than leave a hole. A deleted file would render as a broken
  // picture or a vanished download link on a live page, and the person deleting
  // it has no way to know which pages use it, so the service is the only thing
  // that can tell them. A policy PDF is treated exactly as a picture is.
  const using = await pagesUsing(id);
  if (using.length) {
    const noun = isPictureType(row.contentType) ? "image" : "file";
    throw new ServiceError("invalid", `That ${noun} is on ${using.length === 1 ? "a page" : `${using.length} pages`}: ${using.join(", ")}. Remove it there first.`);
  }

  // Being a COVER is a use too, and the database would not stop this: the FK is
  // ON DELETE SET NULL, so deleting a cover picture succeeds and quietly blanks
  // the cover on whatever it belonged to. That is precisely the hole the check
  // above exists to refuse — an archive row losing its cover with nothing on
  // screen to say why — so it gets the same treatment, and names the issues
  // rather than making the Society hunt for them.
  const coverFor = await filesCoveredBy(id);
  if (coverFor.length) {
    throw new ServiceError(
      "invalid",
      `That picture is the cover for ${coverFor.length === 1 ? "" : `${coverFor.length} files: `}${coverFor.join(", ")}. Change ${coverFor.length === 1 ? "its" : "their"} cover first.`,
    );
  }
  return row;
}

/**
 * What else links to a file, as the Files screen's delete warning names it:
 * emails, event pages, recordings, speakers' bios and journal articles
 * (services/site-file-links.ts). The pages are `usedOn`'s.
 */
export async function fileLinkLines(actor: Actor, id: string): Promise<string[]> {
  // Website at Edit, as the warning is Delete's: and each name only where
  // the role reads its section (`fileLinkLine`).
  if (!isUuid(id)) {
    assertSection(actor, "website", "write");
    throw new ServiceError("not_found", "That file no longer exists");
  }
  const [filed] = await db.select({ folderId: siteFiles.folderId }).from(siteFiles).where(eq(siteFiles.id, id)).limit(1);
  await assertInHome(actor, filed?.folderId ?? null);
  const { fileLinkLine, linksTo } = await import("./site-file-links.js");
  const links = (await linksTo(new Set([id.toLowerCase()]))).get(id.toLowerCase()) ?? [];
  return [...new Set(links.map((l) => fileLinkLine(l, (n) => `“${n}”`, (section) => roleCan(actor, section, "read"))))].sort();
}

/**
 * Delete a file: INTO THE BIN (services/site-file-bin.ts), from which it can
 * be put back with the same id for 30 days. Its row leaves the library, so
 * nothing serves it; its stored object stays until the bin lets it go.
 */
export async function deleteFile(actor: Actor, id: string): Promise<void> {
  if (!roleCan(actor, "website", "write")) {
    const [filed] = isUuid(id) ? await db.select({ folderId: siteFiles.folderId }).from(siteFiles).where(eq(siteFiles.id, id)).limit(1) : [];
    await assertInHome(actor, filed?.folderId ?? null);
  }
  const row = await deletableFile(id);
  const { binFileRow } = await import("./site-file-bin.js");
  await binFileRow(actor?.id ?? null, row);
  await recordAudit({ actor, action: "website.file_deleted", subjectLabel: row.title, detail: { fileId: id, bin: true } });
}

/** The titles of the files this picture is the cover for. Empty for almost
 *  everything in the library, which is the point: only the back issues have
 *  covers, so this is one indexed lookup that finds nothing. */
async function filesCoveredBy(coverId: string): Promise<string[]> {
  const rows = await db.select({ title: siteFiles.title }).from(siteFiles).where(eq(siteFiles.coverFileId, coverId));
  return rows.map((r) => r.title).sort();
}

/** Which addresses use this file — site pages (draft or published) and events. */
async function pagesUsing(mediaId: string, exceptPeople: string[] = []): Promise<string[]> {
  const [rows, eventRows] = await Promise.all([
    db.select({ slug: sitePages.slug, draft: sitePages.draft, published: sitePages.published }).from(sitePages),
    eventPictures(undefined, exceptPeople),
  ]);
  return [
    ...rows.filter((r) => pageUsesMedia(r.draft, mediaId) || pageUsesMedia(r.published, mediaId)).map((r) => `/${r.slug}`),
    ...eventRows.filter((ev) => ev.pictures.has(mediaId)).map((ev) => `/events/${ev.slug}`),
  ];
}

/** A library file an erasure would take (nothing else uses it), with every
 *  stored object it owns: its own, and the earlier versions the bin keeps. */
export type ErasableHeadshot = { id: string; title: string; keys: string[] };
/** One it would not: still used, so the office decides, with where. The lines
 *  are worded for the reader's role (`reads`). */
export type KeptHeadshot = { id: string; title: string; usedOn: string[] };

/**
 * The headshots on these people's event entries (`event_people.image_id`, a
 * library file) and whether each can go with them. 🛑 DELETED ONLY WHEN
 * NOTHING ELSE USES IT, and this delete is permanent (not the bin), so the
 * test is wider than the Files screen's: every page's draft, published copy
 * and EARLIER PUBLISHED VERSIONS, events, other people's headshots, covers, and
 * what links to it by address (`linksTo`: emails, templates, articles,
 * recordings, bios, venues). The erased people's own entries and bios do not
 * count. Any use, or another row on the same stored object, keeps the file,
 * named with where for the office to remove from Website files. Usage is read
 * ONCE for all the files. Whether a line NAMES an email or an unpublished event
 * follows the reader's role (`reads`), never the decision.
 * NO ACTOR: read after the caller's own check.
 */
export async function headshotsOfPeople(memberIds: string[], reads: (section: Section) => boolean = () => false): Promise<{ free: ErasableHeadshot[]; kept: KeptHeadshot[] }> {
  if (!memberIds.length) return { free: [], kept: [] };
  const mine = await db.selectDistinct({ id: eventPeople.imageId }).from(eventPeople).where(and(inArray(eventPeople.memberId, memberIds), isNotNull(eventPeople.imageId)));
  const ids = mine.map((m) => m.id).filter((id): id is string => Boolean(id));
  if (!ids.length) return { free: [], kept: [] };
  const [files, bin, sharedKeys, pageRows, versionRows, eventRows, covers] = await Promise.all([
    db.select().from(siteFiles).where(inArray(siteFiles.id, ids)),
    db.select({ key: siteFilesBin.storageKey, fileId: siteFilesBin.fileId }).from(siteFilesBin).where(inArray(siteFilesBin.fileId, ids)),
    db.select({ id: siteFiles.id, key: siteFiles.storageKey }).from(siteFiles),
    db.select({ slug: sitePages.slug, draft: sitePages.draft, published: sitePages.published }).from(sitePages),
    db.select({ slug: sitePages.slug, content: sitePageVersions.content }).from(sitePageVersions).innerJoin(sitePages, eq(sitePages.id, sitePageVersions.pageId)),
    eventPictures(undefined, memberIds),
    db.select({ cover: siteFiles.coverFileId, title: siteFiles.title }).from(siteFiles).where(inArray(siteFiles.coverFileId, ids)),
  ]);
  const { linksTo, fileLinkLine } = await import("./site-file-links.js");
  const links = await linksTo(new Set(ids.map((i) => i.toLowerCase())), memberIds);
  const usedOn = new Map<string, Set<string>>();
  const use = (id: string, at: string) => usedOn.set(id, (usedOn.get(id) ?? new Set()).add(at));
  for (const r of pageRows) for (const id of new Set([...mediaIdsOnPage(r.draft), ...mediaIdsOnPage(r.published)])) if (ids.includes(id)) use(id, `/${r.slug}`);
  for (const r of versionRows) for (const id of mediaIdsOnPage(r.content)) if (ids.includes(id)) use(id, `/${r.slug} (an earlier version)`);
  for (const ev of eventRows) for (const id of ev.pictures) if (ids.includes(id)) use(id, `/events/${ev.slug}`);
  for (const c of covers) if (c.cover) use(c.cover, `the cover of ${c.title}`);
  for (const [id, ls] of links) for (const l of ls) use(id, fileLinkLine(l, (n) => `“${n}”`, reads));

  // A stored object another library row, or a bin row that is not this file's, holds.
  const mine2 = new Set(ids);
  const binElsewhere = await db
    .select({ key: siteFilesBin.storageKey, id: siteFilesBin.id, fileId: siteFilesBin.fileId })
    .from(siteFilesBin)
    .where(inArray(siteFilesBin.storageKey, [...files.map((f) => f.storageKey), ...bin.map((b) => b.key)]));
  const heldByBin = new Set(binElsewhere.filter((b) => !mine2.has(b.id) && !(b.fileId && mine2.has(b.fileId))).map((b) => b.key));

  const free: ErasableHeadshot[] = [];
  const kept: KeptHeadshot[] = [];
  for (const f of files) {
    const shares = sharedKeys.some((o) => o.id !== f.id && o.key === f.storageKey);
    const used = [...(usedOn.get(f.id) ?? [])];
    if (shares) used.push("another library file");
    if (used.length) kept.push({ id: f.id, title: f.title, usedOn: used.sort() });
    else free.push({ id: f.id, title: f.title, keys: [f.storageKey, ...bin.filter((b) => b.fileId === f.id).map((b) => b.key)].filter((k) => !heldByBin.has(k)) });
  }
  return { free, kept };
}

/** With the members delete, in its transaction: the library rows (and their
 *  earlier versions in the bin) of the files `headshotsOfPeople` said could go.
 *  Their objects went first. */
export async function removeHeadshotRows(tx: Pick<typeof db, "delete">, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await tx.delete(siteFilesBin).where(inArray(siteFilesBin.fileId, ids));
  await tx.delete(siteFiles).where(inArray(siteFiles.id, ids));
}

/**
 * The bytes of any file, members-only or not: it asks nobody's permission. For
 * the seed and tests. 🛑 Never from a public route, which would serve the
 * members-only archive to anyone who asked by id: a public route decides with
 * `getFileMetaForServing` and `canReadMembersOnly` first.
 */
export async function getFileForServing(id: string): Promise<{ bytes: Uint8Array; contentType: string; filename: string } | null> {
  const meta = await getFileMetaForServing(id);
  if (!meta) return null;
  const bytes = await getObject(meta.storageKey);
  return bytes ? { bytes, contentType: meta.contentType, filename: meta.filename } : null;
}

/** Everything the serving route needs to DECIDE, without moving any bytes. */
export async function getFileMetaForServing(
  id: string,
): Promise<{ storageKey: string; contentType: string; sizeBytes: number; filename: string; membersOnly: boolean; folderId: string | null } | null> {
  if (!isUuid(id)) return null;
  const [row] = await db.select().from(siteFiles).where(eq(siteFiles.id, id)).limit(1);
  if (!row) return null;
  // An UNFILED file cannot inherit protection from anywhere, so it is public.
  const covered = row.folderId ? await membersOnlyFolderIds() : new Set<string>();
  return {
    storageKey: row.storageKey,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    filename: row.filename,
    membersOnly: row.folderId ? covered.has(row.folderId) : false,
    folderId: row.folderId,
  };
}

/**
 * May this actor open a members-only file?
 *
 * The member test is `isCurrentMember`, the ONE definition, shared with the
 * journal paywall and the event recordings (services/membership-check.ts);
 * never a copy of its query. A lapsed member is signed in and is not a member
 * for this purpose, which is the whole reason the archive is worth protecting.
 *
 * Staff is `website:read` rather than "not a member": somebody who edits the
 * site has to be able to open what they have just filed, and checking the
 * section keeps that tied to the job rather than to a role name. It is applied
 * HERE rather than inside the shared predicate on purpose: reading by role is
 * a legitimate entitlement, being charged a member's price by role is not.
 */
export async function canReadMembersOnly(actor: Actor, folderId?: string | null): Promise<boolean> {
  if (roleCan(actor, "website", "read")) return true;
  // A role reads what is filed in its own home folders, member or not.
  if (folderId && (await homeFolderIds(actor)).includes(folderId)) return true;
  return isCurrentMember(actor);
}

/**
 * What a public page needs to RENDER a set of pictures it refers to by id:
 * where to fetch each one, how to describe it, and how big it is. Keyed by id
 * so a page showing six costs one query rather than six.
 *
 * PUBLIC, with no actor, for the same reason the serving route is: these are
 * pictures on published pages, and one that needed a session would be a hole
 * on every one of them for a visitor.
 *
 * An id with no row is simply ABSENT from the map. A block or an event can
 * carry a mistyped or since-deleted id, and a public page must render without
 * it rather than 500 over it.
 */
export type ImageRef = { id: string; url: string; alt: string | null; width: number | null; height: number | null };

export async function listImageRefs(ids: string[]): Promise<Map<string, ImageRef>> {
  const clean = ids.filter(isUuid);
  if (!clean.length) return new Map();
  const rows = await db
    .select({ id: siteFiles.id, alt: siteFiles.alt, width: siteFiles.width, height: siteFiles.height, contentType: siteFiles.contentType })
    .from(siteFiles)
    .where(inArray(siteFiles.id, clean));
  // A document filed where a picture was expected renders as a broken image, so
  // it is dropped here rather than served under an <img>.
  return new Map(
    rows.filter((r) => isPictureType(r.contentType)).map((r) => [r.id, { id: r.id, url: imageUrl(r.id), alt: r.alt, width: r.width, height: r.height }]),
  );
}

/** Just the descriptions — what `withImageAlts` fills a page's blank alts from. */
export async function listImageAlts(ids: string[]): Promise<Map<string, string | null>> {
  return new Map([...(await listImageRefs(ids))].map(([id, ref]) => [id, ref.alt]));
}

// ── What still speaks in images and documents ───────────────────────────────
//
// Thin reads for the public renderer, the seed and the migrate scripts. All
// read `site_files`.
//
// A document CATEGORY is a folder name (`DOCUMENT_CATEGORY_LABELS`, the
// mapping migration 20260824T095818_site_files_and_folders filed the documents
// by). A page body names its folder by id, so no page depends on the folder
// keeping that name.

export type SiteImage = {
  id: string;
  url: string;
  title: string;
  filename: string;
  originalFilename: string | null;
  alt: string | null;
  width: number | null;
  height: number | null;
  sizeBytes: number;
  createdAt: string;
  /** Which folder it is in — so a picker can lead with the ones its own
   *  section put there, while leaving every picture reachable. */
  folderId: string | null;
  folderName: string | null;
  /** Whether the actor asking may describe it through this section's door —
   *  `describePicture`'s rules, answered per picture so the admin hides the box
   *  where the service would refuse it, as venues hide Edit (`editable`). */
  describable: boolean;
};

export type SiteDocument = {
  id: string;
  url: string;
  title: string;
  category: DocumentCategory;
  filename: string;
  originalFilename: string | null;
  format: string;
  sizeBytes: number;
  year: number | null;
  sortOrder: number;
};

const asImage = (f: SiteFile, describable: boolean): SiteImage => ({
  id: f.id,
  url: f.url,
  title: f.title,
  filename: f.filename,
  originalFilename: f.originalFilename,
  alt: f.alt,
  width: f.width,
  height: f.height,
  sizeBytes: f.sizeBytes,
  createdAt: f.createdAt,
  folderId: f.folderId,
  folderName: f.folderName,
  describable,
});

/** The folder a legacy category means, by the name the migration gave it. */
export const folderNameForCategory = (category: DocumentCategory): string => DOCUMENT_CATEGORY_LABELS[category];

const categoryForFolder = (folderName: string | undefined): DocumentCategory =>
  DOCUMENT_CATEGORIES.find((c) => DOCUMENT_CATEGORY_LABELS[c] === folderName) ?? "policy";

const asDocument = (f: SiteFile, folderName: string | undefined): SiteDocument => ({
  id: f.id,
  url: f.url,
  title: f.title,
  category: categoryForFolder(folderName),
  filename: f.filename,
  originalFilename: f.originalFilename,
  format: f.format,
  sizeBytes: f.sizeBytes,
  year: f.year,
  sortOrder: f.sortOrder,
});

/** No usage scan: the page editor's picker asks for this on every page load and
 *  has no column to show it in. */
export async function listImages(actor: Actor): Promise<SiteImage[]> {
  return listPictures(actor, "website");
}

/**
 * The door a section's picture routes go through. Events is the one section a
 * role can reach PART of (the Conference organiser), and picking or adding a
 * picture changes no event until somebody places it on one, so the Events door
 * lets in anyone who reaches Events at all.
 */
function assertPictureDoor(actor: Actor, section: Section, level: Level): void {
  if (section === "events") (level === "write" ? assertEventsChange : assertEventsReach)(actor);
  else assertSection(actor, section, level);
}

/** The pictures an event outside Conference shows. */
async function picturesOnOtherEvents(): Promise<Set<string>> {
  const rows = await eventPictures(or(isNull(events.category), ne(events.category, CONFERENCE_CATEGORY)));
  return new Set(rows.flatMap((ev) => [...ev.pictures]));
}

/** The root folder `name` names, found as `ensureFolderInternal` finds it but
 *  never created: a list read has no business adding a folder. */
async function rootFolderId(name: string): Promise<string | null> {
  const wanted = cleanFolderName(name).toLowerCase();
  const rows = await db.select().from(siteFolders);
  return rows.find((f) => f.parentId === null && f.name.toLowerCase() === wanted)?.id ?? null;
}

/**
 * `describePicture`'s two rules as a per-picture answer, for the list: the
 * Website section describes anything; another section only what is filed in
 * its own folder; and a Conference organiser only a picture no event outside
 * Conference shows. The refusals stay in `describePicture` — this is so the
 * admin never offers a box the service would refuse.
 */
async function describeRule(actor: Actor, section: Section): Promise<(f: { id: string; folderId: string | null }) => boolean> {
  const [home, taken] = await Promise.all([
    section === "website" ? Promise.resolve(null) : rootFolderId(SECTION_LABELS[section]),
    conferencesOnly(actor) ? picturesOnOtherEvents() : Promise.resolve(new Set<string>()),
  ]);
  return (f) => (section === "website" || (home !== null && f.folderId === home)) && !taken.has(f.id);
}

/**
 * 🛑 THE PICTURE LIBRARY IS THE SOCIETY'S, NOT THE WEBSITE SECTION'S.
 *
 * An events admin has `website: "none"` (lib/capabilities.ts) and still has to
 * be able to put a speaker's headshot on an event. So the picture half of the
 * library answers to whichever section is doing the using: the Website
 * section's screens pass "website", the event editor passes "events". One
 * upload path, so one downscale, one pixel cap and one idea of a duplicate.
 *
 * PICTURES ONLY, and only reading the list and adding to it. Renaming, filing,
 * folders and deleting stay behind `website:write`, because organising the
 * library is the Website section's job and a picture an event is using cannot
 * be deleted from anywhere (see `deleteFile`).
 *
 * WHAT THIS DOES NOT WIDEN: the documents never appear here, so an unpublished
 * policy draft is no more reachable; and every picture that DOES appear is
 * already served to anyone, without a session, by /api/website/image/<id>,
 * because these pictures are on public pages. So the list adds a way to FIND a
 * public object, not a way to reach a private one. The section check still
 * stands: a role with no `events` permission is refused at this door.
 */
export async function listPictures(actor: Actor, section: Section): Promise<SiteImage[]> {
  assertPictureDoor(actor, section, "read");
  const [files, describable] = await Promise.all([fetchFiles({ kinds: ["image"] }, null), describeRule(actor, section)]);
  return files.map((f) => asImage(f, describable(f)));
}

/**
 * Add a picture to the library on behalf of `section`. See `listPictures`.
 *
 * It lands in a folder named after the section ("Events" for the event
 * editor), created the first time somebody uploads one. A SENSIBLE DEFAULT
 * HOME, not a hidden compartment: an ordinary folder the Website section can
 * rename, move or empty, so the root does not silt up with headshots.
 */
export async function uploadPicture(actor: Actor, section: Section, input: UploadFileInput): Promise<SiteFile & { describable: boolean }> {
  assertPictureDoor(actor, section, "write");
  // Refused HERE rather than left to the branch inside `uploadFileInternal`:
  // that branch would happily file a PDF, and a section reaching the library
  // through this door is asking for a picture.
  if (!isPictureType(input.mime)) throw new ServiceError("invalid", "That file isn't an image we can use (JPEG or PNG)");
  const home = await ensureFolderInternal(actor, SECTION_LABELS[section]);
  const saved = await uploadFileInternal(actor, { ...input, folderId: input.folderId ?? home.id });
  // The picker puts the new picture straight into its list, so it carries the
  // same answer the list would give it.
  return { ...saved, describable: (await describeRule(actor, section))(saved) };
}

/**
 * Describe a picture, on behalf of `section` — the one property of a library
 * file another section may change, and the reason it may is that otherwise it
 * could not change it anywhere.
 *
 * An events admin cannot open the Files screen, so a headshot they upload could
 * never be described at all: the picture would ship undescribed on a public
 * page with no route by which anyone but a superadmin could fix it. Titles,
 * folders and deletion are a different matter and stay behind `website:write`
 * — they are about how the library is ORGANISED, which is not this person's
 * job. A description is about the picture itself.
 *
 * Correcting it here corrects it everywhere the picture appears, which is the
 * whole point of the description living on the file (see PageImage).
 *
 * 🛑 BUT ONLY WITHIN THE SECTION'S OWN FOLDER. Without that line, holding
 * `events:write` would let somebody rewrite the description of the Kingsley
 * Hall photograph on /about/history — text on a page in a section they cannot
 * otherwise see at all. The folder is where this section's uploads land, so the
 * rule covers exactly the pictures it is answerable for. A picture borrowed
 * from elsewhere in the library — a returning speaker's headshot the Website
 * section filed years ago — already carries somebody's description, and
 * correcting THAT one is their job, on their screen.
 */
export async function describePicture(actor: Actor, section: Section, id: string, alt: string): Promise<SiteFile> {
  assertPictureDoor(actor, section, "write");
  if (!isUuid(id)) throw new ServiceError("not_found", "That image no longer exists");
  const [existing] = await db.select().from(siteFiles).where(eq(siteFiles.id, id)).limit(1);
  if (!existing) throw new ServiceError("not_found", "That image no longer exists");
  if (!isPictureType(existing.contentType)) throw new ServiceError("invalid", "Only an image can be described");
  // 🛑 A CONFERENCE ORGANISER DESCRIBES ONLY WHAT NO OTHER EVENT SHOWS. The
  // description is the picture's, so correcting it corrects every event that
  // uses it, and one of those may be an event they cannot see.
  // The admin hides the box for such a picture (`describable`), so this is
  // reached only by a hand-made request.
  if (conferencesOnly(actor) && (await picturesOnOtherEvents()).has(id)) throw new ServiceError("forbidden", "Another event uses this picture.");

  // The Website section owns the library, so it is bounded by nothing here; any
  // other section reaches only what is filed under its own name.
  if (section !== "website") {
    const home = await ensureFolderInternal(actor, SECTION_LABELS[section]);
    if (existing.folderId !== home.id) {
      throw new ServiceError("invalid", `That image is filed outside ${SECTION_LABELS[section]}, so its description belongs to whoever put it there.`);
    }
  }

  const [row] = await db
    .update(siteFiles)
    .set({ alt: alt.trim().slice(0, 500) || null, updatedAt: new Date() })
    .where(eq(siteFiles.id, id))
    .returning();
  // Audited like every other change to the library — this one writes text onto
  // a public page, so "who changed that?" has to have an answer.
  await recordAudit({ actor, action: "website.file_described", subjectLabel: row!.title, detail: { fileId: id, alt: row!.alt } });
  return withFolderName(row!, (await siteUsage()).usedOn.get(id) ?? []);
}

/** The public read: no actor, because these are published documents. */
export async function listDocuments(category?: DocumentCategory): Promise<SiteDocument[]> {
  const folders = await db.select().from(siteFolders);
  const nameById = new Map(folders.map((f) => [f.id, f.name]));
  const wanted = category ? folders.find((f) => f.name === folderNameForCategory(category)) : undefined;
  if (category && !wanted) return [];

  const rows = await db
    .select()
    .from(siteFiles)
    .where(wanted ? eq(siteFiles.folderId, wanted.id) : undefined)
    .orderBy(asc(siteFiles.sortOrder), asc(siteFiles.title));
  const docs = rows
    .filter((r) => !isPictureType(r.contentType))
    .map((r) => asDocument(toFile(r), nameById.get(r.folderId ?? "")));

  // Accounts read newest first, always. They are a sequence of years and the
  // one somebody wants is this year's.
  return docs.sort((a, b) => {
    if (a.category !== b.category) return 0;
    if (a.category === "accounts") return (b.year ?? 0) - (a.year ?? 0);
    return a.sortOrder - b.sortOrder || a.title.localeCompare(b.title, "en-GB");
  });
}

/**
 * WHAT A PAGE'S DOCUMENTS LIST SHOWS: one folder, by id, read by the public.
 *
 * PUBLIC, with no actor, exactly like `listDocuments` above: a policy the
 * Society publishes is published. `listFiles` is the ADMIN read and asks for
 * `website:read`, which a visitor does not have.
 *
 * By ID, not by name. A folder is a row the Society renames, so renaming
 * "Policies" changes the heading on the published page with nothing touching
 * the page, and never empties it.
 */

export type FolderListing = {
  id: string;
  /** What the heading on the page says. Read now, not stored. */
  name: string;
  /**
   * `cover` is the file's cover picture, or null when it has none — which is
   * the normal case, since only the newsletter back issues carry one.
   *
   * 🛑 A COVER IS NOT GATED, AND THAT IS THE POINT. Only the bytes behind the
   * row need a member; the picture is served like any other image. The
   * signed-out reader is exactly who a cover is worth most to, because they
   * cannot open the issue to find out what is in it — so the gated row carries
   * the cover too.
   */
  files: { id: string; url: string; title: string; format: string; year: number | null; cover: SiteFileCover | null }[];
  /**
   * Whether opening one of these files needs a member, inheritance already
   * resolved, so a subfolder of a protected folder reports `true` without
   * carrying its own switch.
   *
   * 🛑 THE LISTING HAS TO CARRY THIS OR THE ROW LIES: a gated issue would render
   * the same "PDF ↓" download affordance as a public policy, for something that
   * answers with a redirect to sign-in.
   */
  membersOnly: boolean;
  /** Subfolders with anything in them, in the Society's order. A page that lists a
   *  folder lists everything under it — reorganising the library into
   *  subfolders must not silently empty a published page. */
  folders: FolderListing[];
};

/** Every folder named, with its files and its subfolders, in one pair of
 *  queries. The folder table is read whole — it is small, and the subtree walk
 *  needs every row anyway. */
export async function listPublicFolders(folderIds: string[]): Promise<Map<string, FolderListing>> {
  const ids = [...new Set(folderIds.filter(isUuid))];
  if (!ids.length) return new Map();

  // The SAME resolver the serving route uses, so the label on the row and the
  // answer at the door can never disagree. Cheap: one read of a small table.
  const [allFolders, membersOnly] = await Promise.all([db.select().from(siteFolders), membersOnlyFolderIds()]);
  const wanted = new Set(ids.filter((id) => allFolders.some((f) => f.id === id)));
  const subtreeIds = new Set<string>(wanted);
  for (const id of wanted) for (const d of descendantFolderIds(allFolders, id)) subtreeIds.add(d);
  if (!subtreeIds.size) return new Map();

  const rows = await db
    .select()
    .from(siteFiles)
    .where(inArray(siteFiles.folderId, [...subtreeIds]))
    .orderBy(asc(siteFiles.sortOrder), asc(siteFiles.title));

  // One query for every cover in the subtree, not one per row: the archive is
  // 26 files and the covers live in a different folder entirely, so they are
  // never among `rows`.
  const covers = await coversFor(rows);

  const filesByFolder = new Map<string, FolderListing["files"]>();
  for (const row of rows) {
    // A picture in a documents folder is somebody filing a photograph, not a
    // policy. It stays in the library and off the list rather than rendering as
    // a download link to a JPEG.
    if (isPictureType(row.contentType) || !row.folderId) continue;
    const files = filesByFolder.get(row.folderId) ?? [];
    files.push({
      id: row.id,
      url: documentUrl(row.id),
      title: row.title,
      format: row.filename.split(".").pop()?.toLowerCase() ?? "",
      year: row.year,
      cover: covers.get(row.id) ?? null,
    });
    filesByFolder.set(row.folderId, files);
  }

  // Accounts read newest first — a sequence of years where the one somebody
  // wants is this year's. The rule is the YEAR being set, not the folder's
  // name, so it survives the folder being renamed.
  for (const files of filesByFolder.values()) {
    if (files.every((f) => f.year !== null)) files.sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
  }

  const tree = buildFolderTree(allFolders.map((f) => ({ id: f.id, name: f.name, parentId: f.parentId, sortOrder: f.sortOrder })));
  const nodeById = new Map<string, FolderNode<FolderLike>>();
  const indexNodes = (nodes: FolderNode<FolderLike>[]): void => {
    for (const n of nodes) {
      nodeById.set(n.id, n);
      indexNodes(n.children);
    }
  };
  indexNodes(tree);

  // An empty subfolder is a filing intention, not content: it renders nothing,
  // so it is pruned rather than shipping an empty heading.
  const toListing = (node: FolderNode<FolderLike>): FolderListing => ({
    id: node.id,
    name: node.name,
    files: filesByFolder.get(node.id) ?? [],
    membersOnly: membersOnly.has(node.id),
    folders: node.children.map(toListing).filter((c) => c.files.length > 0 || c.folders.length > 0),
  });

  const out = new Map<string, FolderListing>();
  for (const id of wanted) {
    const node = nodeById.get(id);
    if (node) out.set(id, toListing(node));
  }
  return out;
}

