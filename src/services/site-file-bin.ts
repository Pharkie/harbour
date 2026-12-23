import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { members, siteFiles, siteFilesBin, siteFolders } from "../db/schema/index.js";
import { nameOf } from "../lib/member-name.js";
import { isUuid } from "../lib/site-blocks.js";
import { recordAudit } from "./audit.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { dropBinnedPhoto, isFileRow } from "./photo-bin.js";
import { deleteObject, putObject, readObject } from "./storage.js";

// THE FILES SCREEN'S BIN. Deleting a website file (site-media.ts `deleteFile`,
// on the screen or through a key's `delete_file`) moves its row here and
// leaves its stored object where it was, so Restore puts it back with the
// same id and every link to it works again. It goes for good after
// `BIN_DAYS` (the nightly housekeeping, services/jobs.ts), or when a person
// deletes it from the bin or empties the bin: those two are permanent, and
// stay Harbour's, never a key's (lib/mcp-tools/website.ts).
//
// Replacing a file's bytes (site-media.ts `replaceFile`) puts the old bytes
// here too, as an EARLIER VERSION of that file (`fileId`): Restore puts them
// back on the file, and the bytes it then carries come here in their turn.
//
// Every bin row owns its stored object: an earlier version's bytes are copied
// to `website/bin/<its id>/` first, so no later replace or rename writes over
// them (a rename onto a key a bin row holds is refused, site-media.ts).
//
// A file that was members only is never opened to everyone unsaid: a restore
// that would (its folder opened or gone since, or an earlier version going back
// on a file that is public now) is refused to a key, and the screen asks first.
//
// A person's replaced or removed photo is kept here too, for as long, and never
// listed, restored or deleted from the Files screen (services/photo-bin.ts).
//
// Who reaches it: Website at Edit. A role that deletes in its own home folder
// (lib/role-homes.ts) sends the file here too; Website puts it back.

export const BIN_DAYS = 30;

type FileRow = typeof siteFiles.$inferSelect;

export type BinnedFile = {
  id: string;
  title: string;
  /** The folder it was in, by name; null for unfiled. */
  folderName: string | null;
  contentType: string;
  sizeBytes: number;
  deletedAt: string;
  deletedBy: string | null;
  /** When the nightly housekeeping lets it go. */
  goesAt: string;
  /** An earlier version's file, by its name now; null for a deleted file. */
  earlierVersionOf: string | null;
  /** Members only, and its folder has gone: a restore needs a folder. */
  needsFolder: boolean;
  /** Members only, and it would go back where anyone can open it: the screen asks first. */
  opensToEveryone: boolean;
};

const snapshot = (row: FileRow): Record<string, unknown> => JSON.parse(JSON.stringify(row)) as Record<string, unknown>;

async function folderFacts(folderId: string | null): Promise<{ name: string | null; membersOnly: boolean }> {
  if (!folderId) return { name: null, membersOnly: false };
  const [folder] = await db.select({ name: siteFolders.name }).from(siteFolders).where(eq(siteFolders.id, folderId)).limit(1);
  const { membersOnlyFolderIds } = await import("./site-media.js");
  return { name: folder?.name ?? null, membersOnly: (await membersOnlyFolderIds()).has(folderId) };
}

/** Called by `deleteFile` after its checks: the row into the bin, out of the library. */
export async function binFileRow(deletedBy: string | null, row: FileRow): Promise<void> {
  const folder = await folderFacts(row.folderId);
  await db.transaction(async (tx) => {
    // A file binned, restored and binned again: the newer row wins.
    await tx.delete(siteFilesBin).where(eq(siteFilesBin.id, row.id));
    await tx.insert(siteFilesBin).values({
      id: row.id,
      row: snapshot(row),
      title: row.title,
      folderName: folder.name,
      storageKey: row.storageKey,
      deletedBy,
      membersOnly: folder.membersOnly,
    });
    await tx.delete(siteFiles).where(eq(siteFiles.id, row.id));
  });
}

/** Where an earlier version's bytes are kept: its own, so nothing writes over them. */
const binKey = (binId: string, filename: string): string => `website/bin/${binId}/${filename || "file"}`;

/**
 * Before a replace (or a restore of an earlier version) changes a file's
 * bytes: copy the bytes it carries now into the bin, as an earlier version of
 * it. Returns the bin row's id, for Undo; the caller writes the bin row with
 * `binVersionRow` once the file row has moved on, so a failure between leaves
 * an orphaned copy, never a bin row with nothing behind it.
 */
export async function copyToBin(row: FileRow): Promise<{ binId: string; key: string } | null> {
  const binId = randomUUID();
  const key = binKey(binId, row.filename);
  const read = await readObject(row.storageKey);
  // Its bytes are lost: nothing to keep, and Replace is how staff mend it.
  if (read.status === "absent") return null;
  if (read.status !== "ok" || !(await putObject(key, read.bytes, row.contentType))) throw new ServiceError("invalid", "The file couldn't be saved");
  return { binId, key };
}

export async function binVersionRow(deletedBy: string | null, row: FileRow, copy: { binId: string; key: string }): Promise<void> {
  const folder = await folderFacts(row.folderId);
  await db.insert(siteFilesBin).values({
    id: copy.binId,
    row: snapshot({ ...row, storageKey: copy.key }),
    title: row.title,
    folderName: folder.name,
    storageKey: copy.key,
    deletedBy,
    membersOnly: folder.membersOnly,
    fileId: row.id,
  });
}

/** Is `key` held by a binned file? A rename onto it would write over its bytes. */
export async function binHoldsKey(key: string): Promise<boolean> {
  const [held] = await db.select({ id: siteFilesBin.id }).from(siteFilesBin).where(eq(siteFilesBin.storageKey, key)).limit(1);
  return Boolean(held);
}

const folderOf = (row: Record<string, unknown>): string | null => (typeof row.folderId === "string" ? row.folderId : null);

async function binRowOrRefuse(id: string): Promise<typeof siteFilesBin.$inferSelect> {
  const [row] = isUuid(id) ? await db.select().from(siteFilesBin).where(and(eq(siteFilesBin.id, id), isFileRow)).limit(1) : [];
  if (!row) throw new ServiceError("not_found", "That file is not in the bin");
  return row;
}

/** The bin, newest first. Website at Edit. */
export async function listBin(actor: Actor): Promise<BinnedFile[]> {
  assertSection(actor, "website", "write");
  const reach = await db.select().from(siteFilesBin).where(isFileRow).orderBy(desc(siteFilesBin.deletedAt));
  const ids = [...new Set(reach.map((r) => r.deletedBy).filter((v): v is string => !!v))];
  const names = ids.length ? new Map((await db.select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(inArray(members.id, ids))).map((m) => [m.id, nameOf(m)])) : new Map<string, string>();
  const fileIds = [...new Set(reach.map((r) => r.fileId).filter((v): v is string => !!v))];
  const files = fileIds.length ? new Map((await db.select({ id: siteFiles.id, title: siteFiles.title }).from(siteFiles).where(inArray(siteFiles.id, fileIds))).map((f) => [f.id, f.title])) : new Map<string, string>();
  const folderIds = new Set((await db.select({ id: siteFolders.id }).from(siteFolders)).map((f) => f.id));
  const { membersOnlyFolderIds } = await import("./site-media.js");
  const covered = await membersOnlyFolderIds();
  const liveFolders = fileIds.length ? new Map((await db.select({ id: siteFiles.id, folderId: siteFiles.folderId }).from(siteFiles).where(inArray(siteFiles.id, fileIds))).map((f) => [f.id, f.folderId])) : new Map<string, string | null>();
  return reach.map((r) => {
    const folder = folderOf(r.row);
    const needsFolder = !r.fileId && r.membersOnly && !(folder && folderIds.has(folder));
    // Where it would go: an earlier version onto its file (none while that is in
    // the bin too), a deleted file back into its folder.
    const goesBack = !r.fileId || liveFolders.has(r.fileId);
    const dest = r.fileId ? (liveFolders.get(r.fileId) ?? null) : folder;
    return {
      id: r.id,
      title: r.title,
      folderName: r.folderName,
      contentType: String(r.row.contentType ?? ""),
      sizeBytes: Number(r.row.sizeBytes ?? 0),
      deletedAt: r.deletedAt.toISOString(),
      deletedBy: r.deletedBy ? (names.get(r.deletedBy) ?? null) : null,
      goesAt: new Date(r.deletedAt.getTime() + BIN_DAYS * 86_400_000).toISOString(),
      earlierVersionOf: r.fileId ? (files.get(r.fileId) ?? r.title) : null,
      needsFolder,
      opensToEveryone: r.membersOnly && !needsFolder && goesBack && !(dest && covered.has(dest)),
    };
  });
}

const dateOr = (v: unknown, fallback: Date): Date => (typeof v === "string" || v instanceof Date ? new Date(v) : fallback);
const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
const numOrNull = (v: unknown): number | null => (typeof v === "number" ? v : null);

/** What a key is told of a restore that would open a members-only file. */
export async function refuseKeyOpening(): Promise<never> {
  const { FILES_LINK } = await import("./agent-website.js");
  throw new ServiceError("invalid", `Restored there it would be open to everyone, not members only as it was, so it is restored in Harbour: ${FILES_LINK()}`);
}

/** Refuse a restore that would open a members-only file to everyone, unless a
 *  person at the screen has said it may. A key never may. */
async function refuseUnsaidOpening(actor: Actor, said: boolean | undefined): Promise<void> {
  if (actor?.viaKey) await refuseKeyOpening();
  if (!said) throw new ServiceError("invalid", "It was members only and would now be open to everyone: restore it from the bin to confirm that");
}

/** The same refusal again, inside the restore's own transaction: a folder opened
 *  or a file moved since the check above either waits for the commit or is seen
 *  here. The share lock is what holds the folders still. */
async function recheckOpening(tx: DbOrTx, actor: Actor, said: boolean | undefined, folderId: () => Promise<string | null>): Promise<void> {
  if (said && !actor?.viaKey) return;
  await tx.execute(sql`lock table site_folders in share mode`);
  const into = await folderId();
  const { membersOnlyFolderIds } = await import("./site-media.js");
  if (!(into && (await membersOnlyFolderIds(tx)).has(into))) await refuseUnsaidOpening(actor, said);
}

/**
 * Put a binned file back in the library, with its id, name and details: into
 * its folder if the folder is still there, else at the top level, or into
 * `into` (the screen's choice, for a members-only file whose folder has gone).
 * An earlier version goes back on its file instead. Refused when the same
 * file has been added again since (one library holds a file once), and when it
 * would open a members-only file to everyone without `openToEveryone`.
 */
export async function restoreFile(actor: Actor, id: string, opts: { into?: string | null; openToEveryone?: boolean } = {}): Promise<{ id: string; title: string; folderId: string | null }> {
  assertSection(actor, "website", "write");
  const binned = await binRowOrRefuse(id);
  if (binned.fileId) return restoreVersion(actor, binned, opts.openToEveryone);
  const r = binned.row;
  const hash = strOrNull(r.contentHash);
  if (hash) {
    const [dup] = await db.select({ title: siteFiles.title }).from(siteFiles).where(eq(siteFiles.contentHash, hash)).limit(1);
    if (dup) throw new ServiceError("invalid", `That file is in the library again, as "${dup.title}"`);
  }
  const want = opts.into !== undefined ? opts.into : folderOf(r);
  const [folder] = want ? await db.select({ id: siteFolders.id }).from(siteFolders).where(eq(siteFolders.id, want)).limit(1) : [];
  if (opts.into && !folder) throw new ServiceError("not_found", "That folder no longer exists");
  const { membersOnlyFolderIds } = await import("./site-media.js");
  const membersOnly = folder ? (await membersOnlyFolderIds()).has(folder.id) : false;
  if (binned.membersOnly && !membersOnly) {
    if (!actor?.viaKey && !folder && opts.into === undefined) throw new ServiceError("invalid", "Its members-only folder has gone: choose a folder for it");
    await refuseUnsaidOpening(actor, opts.openToEveryone);
  }
  const coverWant = strOrNull(r.coverFileId);
  const [cover] = coverWant ? await db.select({ id: siteFiles.id }).from(siteFiles).where(eq(siteFiles.id, coverWant)).limit(1) : [];
  const uploaderWant = strOrNull(r.uploadedBy);
  const [uploader] = uploaderWant ? await db.select({ id: members.id }).from(members).where(eq(members.id, uploaderWant)).limit(1) : [];
  const now = new Date();
  const values = {
    id: binned.id,
    folderId: folder?.id ?? null,
    title: String(r.title ?? binned.title),
    storageKey: binned.storageKey,
    filename: String(r.filename ?? ""),
    originalFilename: strOrNull(r.originalFilename),
    contentType: String(r.contentType ?? "application/octet-stream"),
    sizeBytes: Number(r.sizeBytes ?? 0),
    contentHash: hash,
    alt: strOrNull(r.alt),
    width: numOrNull(r.width),
    height: numOrNull(r.height),
    year: numOrNull(r.year),
    coverFileId: cover?.id ?? null,
    sortOrder: numOrNull(r.sortOrder) ?? 0,
    uploadedBy: uploader?.id ?? null,
    createdAt: dateOr(r.createdAt, now),
    updatedAt: now,
  };
  // The bin row goes first: a second restore, or the nightly purge, that got
  // there before finds nothing and stops here.
  const restored = await db.transaction(async (tx) => {
    const gone = await tx.delete(siteFilesBin).where(eq(siteFilesBin.id, binned.id)).returning({ id: siteFilesBin.id });
    if (!gone.length) return false;
    if (binned.membersOnly) await recheckOpening(tx, actor, opts.openToEveryone, async () => values.folderId);
    await tx.insert(siteFiles).values(values);
    return true;
  });
  if (!restored) throw new ServiceError("not_found", "That file is not in the bin");
  await recordAudit({ actor, action: "website.file_restored", subjectLabel: values.title, detail: { fileId: binned.id } });
  const { afterFileChange } = await import("./site-media.js");
  await afterFileChange(values);
  return { id: values.id, title: values.title, folderId: values.folderId };
}

/** An earlier version back on its file; the bytes the file carries now take its place in the bin. */
async function restoreVersion(actor: Actor, binned: typeof siteFilesBin.$inferSelect, openToEveryone: boolean | undefined): Promise<{ id: string; title: string; folderId: string | null }> {
  const fileId = binned.fileId!;
  const [live] = await db.select().from(siteFiles).where(eq(siteFiles.id, fileId)).limit(1);
  if (!live) throw new ServiceError("not_found", "Its file is not in the library: restore that first");
  if (binned.membersOnly) {
    const { membersOnlyFolderIds } = await import("./site-media.js");
    if (!(live.folderId && (await membersOnlyFolderIds()).has(live.folderId))) await refuseUnsaidOpening(actor, openToEveryone);
  }
  const r = binned.row;
  const hash = strOrNull(r.contentHash);
  if (hash) {
    const [dup] = await db.select({ title: siteFiles.title }).from(siteFiles).where(and(eq(siteFiles.contentHash, hash), ne(siteFiles.id, fileId))).limit(1);
    if (dup) throw new ServiceError("invalid", `That file is in the library again, as "${dup.title}"`);
  }
  const copy = await copyToBin(live);
  const patch = {
    storageKey: binned.storageKey,
    filename: String(r.filename ?? live.filename),
    originalFilename: strOrNull(r.originalFilename),
    contentType: String(r.contentType ?? live.contentType),
    sizeBytes: Number(r.sizeBytes ?? live.sizeBytes),
    contentHash: hash,
    width: numOrNull(r.width),
    height: numOrNull(r.height),
    updatedAt: new Date(),
  };
  const row = await db
    .transaction(async (tx) => {
      const gone = await tx.delete(siteFilesBin).where(eq(siteFilesBin.id, binned.id)).returning({ id: siteFilesBin.id });
      if (!gone.length) return null;
      if (binned.membersOnly) {
        await recheckOpening(tx, actor, openToEveryone, async () => (await tx.select({ folderId: siteFiles.folderId }).from(siteFiles).where(eq(siteFiles.id, fileId)).for("update"))[0]?.folderId ?? null);
      }
      const [updated] = await tx.update(siteFiles).set(patch).where(eq(siteFiles.id, fileId)).returning();
      return updated ?? null;
    })
    .catch(async (e: unknown) => {
      if (copy) await deleteObject(copy.key);
      throw e;
    });
  if (!row) {
    if (copy) await deleteObject(copy.key);
    throw new ServiceError("not_found", "That file is not in the bin");
  }
  if (copy) await binVersionRow(actor?.id ?? null, live, copy);
  // The bytes now kept in the bin are a copy: the file's own key, if no row holds it, goes.
  if (live.storageKey !== row.storageKey) {
    const [inUse] = await db.select({ id: siteFiles.id }).from(siteFiles).where(eq(siteFiles.storageKey, live.storageKey)).limit(1);
    if (!inUse && !(await binHoldsKey(live.storageKey))) await deleteObject(live.storageKey);
  }
  await recordAudit({ actor, action: "website.file_restored", subjectLabel: live.title, detail: { fileId, earlierVersion: binned.id } });
  const { afterFileChange } = await import("./site-media.js");
  await afterFileChange(row);
  return { id: row.id, title: row.title, folderId: row.folderId };
}

/** The row first, then the bytes: the worst case is an orphaned object, never a row pointing at nothing. */
async function purge(row: typeof siteFilesBin.$inferSelect): Promise<boolean> {
  const gone = await db.delete(siteFilesBin).where(eq(siteFilesBin.id, row.id)).returning({ id: siteFilesBin.id });
  // Restored, or purged, meanwhile: its bytes are not this call's to delete.
  if (!gone.length) return false;
  // A restore and a re-delete can leave a newer library row on the same key: keep its bytes.
  const [inUse] = await db.select({ id: siteFiles.id }).from(siteFiles).where(eq(siteFiles.storageKey, row.storageKey)).limit(1);
  if (!inUse && !(await binHoldsKey(row.storageKey))) await deleteObject(row.storageKey);
  return true;
}

/** Delete one binned file for good. A person's act, on the Files screen. */
export async function purgeFile(actor: Actor, id: string): Promise<{ title: string }> {
  assertSection(actor, "website", "write");
  const binned = await binRowOrRefuse(id);
  if (!(await purge(binned))) throw new ServiceError("not_found", "That file is not in the bin");
  await recordAudit({ actor, action: "website.file_purged", subjectLabel: binned.title, detail: { fileId: binned.id } });
  return { title: binned.title };
}

/** Empty the whole bin. Website at Edit. */
export async function emptyBin(actor: Actor): Promise<{ files: number }> {
  assertSection(actor, "website", "write");
  const rows = await db.select().from(siteFilesBin).where(isFileRow);
  const done: string[] = [];
  for (const row of rows) if (await purge(row)) done.push(row.id);
  if (done.length) await recordAudit({ actor, action: "website.file_purged", subjectLabel: `${done.length} ${done.length === 1 ? "file" : "files"} (the bin emptied)`, detail: { fileIds: done } });
  return { files: done.length };
}

/** The nightly housekeeping: what has been in the bin `BIN_DAYS` goes for good. */
export async function purgeExpiredBin(): Promise<number> {
  const rows = await db
    .select()
    .from(siteFilesBin)
    .where(lt(siteFilesBin.deletedAt, sql`now() - (${BIN_DAYS} * interval '1 day')`));
  let n = 0;
  // A person's binned photo (services/photo-bin.ts) goes with them, everywhere.
  for (const row of rows) if (row.row.photoOf ? await dropBinnedPhoto(db, row.id, row.storageKey) : await purge(row)) n++;
  return n;
}
