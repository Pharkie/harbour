
import { FILES_LINK, fileLibrary, type FileLibrary } from "./agent-website.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";

// PHASE 3b: DELETING A FILE, AND A FOLDER'S ACCESS OR THE FOLDER ITSELF,
// THROUGH A KEY (services/mcp-website.ts `delete_file`, `folder_access`;
// services/agent-website-holds.ts). Each always held: a delete can't be
// undone, and who may open a file is public. Each runs the Files screen's own
// service (services/site-media.ts) behind Website at Edit, each pre-hold check
// refuses what the act would refuse, and each card names, from Harbour's
// records, every file whose access changes and every page, event and email
// that shows or links to it, bound to a snapshot of them.

/** The most files a card names: an owner allows what they see, never a cut list. */
const MOST_FILES = 100;

// ── What links to a file outside the website's pages ─────────────────────────

// ── Deleting a file ──────────────────────────────────────────────────────────

/** May `actor` delete it? Website at Edit, then `deleteFile`'s own refusals:
 *  a file placed on a page or event, or a document's cover, is refused. */
export async function assertFileDelete(actor: Actor, id: string): Promise<void> {
  assertSection(actor, "website", "write");
  const { deletableFile } = await import("./site-media.js");
  await deletableFile(id);
}

/** Delete it, as the owner allowed (`deleteFile`, which checks again). */
export async function deleteFileForKey(actor: Actor, id: string): Promise<{ name: string }> {
  await assertFileDelete(actor, id);
  const lib = await fileLibrary();
  const name = lib.fileOrRefuse(id).title;
  const { deleteFile } = await import("./site-media.js");
  await deleteFile(actor, id);
  return { name };
}

// ── Adding a file, or new bytes for one (14 Dec 2026) ────────────────────────

export type UploadArgs = {
  upload_id?: string;
  content_base64?: string;
  content_type?: string;
  file_name: string;
  name?: string;
  into?: string | null;
  year?: number | null;
  description?: string;
  replace_file_id?: string;
};

type Bytes = { bytes: Uint8Array; mime: string; done: () => Promise<void> };

/** The bytes, from the upload link or inline; one way, not both. */
async function bytesOf(keyId: string, a: UploadArgs): Promise<Bytes> {
  if ((a.upload_id === undefined) === (a.content_base64 === undefined)) throw new ServiceError("invalid", "Give the file as upload_id (from upload_link) or as content_base64, one of the two.");
  if (a.upload_id) {
    const { takeUpload } = await import("./agent-links.js");
    return takeUpload(keyId, a.upload_id);
  }
  if (!a.content_type) throw new ServiceError("invalid", "Give content_type with content_base64.");
  const clean = a.content_base64!.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) throw new ServiceError("invalid", "content_base64 is not base64.");
  return { bytes: new Uint8Array(Buffer.from(clean, "base64")), mime: a.content_type, done: async () => {} };
}

/** What the call would do, refused where it would be refused. */
async function uploadPlan(actor: Actor, a: UploadArgs): Promise<{ replacing: FileLibrary["files"][number] | null }> {
  const { assertLibraryUpload } = await import("./site-media.js");
  assertLibraryUpload(actor);
  const lib = await fileLibrary();
  if (a.replace_file_id) {
    if (a.name !== undefined || a.into !== undefined || a.year !== undefined || a.description !== undefined) {
      throw new ServiceError("invalid", "replace_file_id changes the file's contents only: change its name, folder, year or description with organise_files.");
    }
    return { replacing: lib.fileOrRefuse(a.replace_file_id) };
  }
  if (a.into) lib.folderOrRefuse(a.into);
  return { replacing: null };
}

/** The dry run: every check the upload makes, nothing stored, the bytes left waiting. */
export async function uploadCheck(actor: Actor, keyId: string, a: UploadArgs): Promise<Record<string, unknown>> {
  const { replacing } = await uploadPlan(actor, a);
  const got = await bytesOf(keyId, a);
  const { checkUpload } = await import("./site-media.js");
  const checked = await checkUpload(actor, got);
  return replacing ? { would_replace: { id: replacing.id, name: replacing.title }, ...checked } : { would_add: { name: a.name ?? null, file_name: a.file_name, into: a.into ?? null }, ...checked };
}

/** Add it (`uploadFile`), or put its bytes in an existing file (`replaceFile`):
 *  the Files screen's own services, every check theirs. */
export async function uploadForKey(actor: Actor, keyId: string, a: UploadArgs): Promise<Record<string, unknown> & { id: string }> {
  const { replacing } = await uploadPlan(actor, a);
  const got = await bytesOf(keyId, a);
  const media = await import("./site-media.js");
  const { baseUrl } = await import("../lib/env.js");
  const { isPictureType } = await import("../lib/site-files.js");
  const kept = replacing ? await media.replaceFileKeeping(actor, replacing.id, { bytes: got.bytes, mime: got.mime, filename: a.file_name }) : null;
  const saved = kept
    ? kept.file
    : await media.uploadFile(actor, {
        bytes: got.bytes,
        mime: got.mime,
        filename: a.file_name,
        ...(a.name !== undefined ? { title: a.name } : {}),
        ...(a.description !== undefined ? { alt: a.description } : {}),
        folderId: a.into ?? null,
        year: a.year ?? null,
      });
  await got.done();
  const picture = isPictureType(saved.contentType);
  return {
    [replacing ? "replaced" : "added"]: true,
    id: saved.id,
    name: saved.title,
    file_name: saved.filename,
    folder: saved.folderId ? { id: saved.folderId, name: saved.folderName } : null,
    size_bytes: saved.sizeBytes,
    address: `${baseUrl()}${picture ? media.imageUrl(saved.id) : media.documentUrl(saved.id)}`,
    ...(kept?.earlierVersionId ? { earlier_version_in_bin: { id: kept.earlierVersionId }, restore_with: "organise_files, act restore_file, with the earlier version's id" } : {}),
    ...(picture && !saved.alt ? { still_to_do: "The picture has no description (its alt text): give it one with organise_files, change_file." } : {}),
    harbour_link: FILES_LINK(),
  };
}

// ── A folder: members only or open, or deleted ───────────────────────────────

export const FOLDER_ACTS = ["members_only", "delete"] as const;
export type FolderArgs = { act: (typeof FOLDER_ACTS)[number]; members_only?: boolean };

type FolderShape = { id: string; parentId: string | null; membersOnly: boolean };

/** The folders a members-only switch covers, as `membersOnlyFolderIds`
 *  resolves them, over a tree as it would be after the change. */
function coveredBy(rows: readonly FolderShape[]): Set<string> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const covered = new Set<string>();
  for (const row of rows) {
    const seen = new Set<string>();
    for (let n: FolderShape | undefined = row; n && !seen.has(n.id); n = n.parentId ? byId.get(n.parentId) : undefined) {
      seen.add(n.id);
      if (n.membersOnly) {
        covered.add(row.id);
        break;
      }
    }
  }
  return covered;
}

export type FolderPlan = {
  folder: FileLibrary["folders"][number];
  act: FolderArgs["act"];
  membersOnly: boolean;
  /** Files whose access changes, each now members only after or not. */
  changed: FileLibrary["files"];
  /** For a delete: where its files and folders go, and how many. */
  parentId: string | null;
  files: number;
  folders: number;
  /** For a delete: pages whose document list shows it through a folder above. */
  headings: string[];
};

/**
 * What the act changes, refused where the Files screen's service would refuse
 * it: a switch already set, and more files than a card can name. A delete's
 * own refusals are `deletableFolder`'s (services/site-media.ts), made first by
 * `assertFolderAccess`.
 */
export function folderPlan(lib: FileLibrary, id: string, a: FolderArgs): FolderPlan {
  const folder = lib.folderOrRefuse(id);
  const shape: FolderShape[] = lib.folders.map((f) => ({ id: f.id, parentId: f.parentId, membersOnly: f.membersOnly }));
  const before = coveredBy(shape);
  let after: Set<string>;
  let folderAfter = (folderId: string | null) => folderId;
  const kids = lib.folders.filter((f) => f.parentId === folder.id);
  let headings: string[] = [];
  if (a.act === "members_only") {
    if (typeof a.members_only !== "boolean") throw new ServiceError("invalid", "Give members_only: true or false");
    if (folder.membersOnly === a.members_only) throw new ServiceError("invalid", a.members_only ? "That folder is members only already" : "That folder is not members only");
    after = coveredBy(shape.map((f) => (f.id === folder.id ? { ...f, membersOnly: a.members_only! } : f)));
  } else {
    after = coveredBy(shape.filter((f) => f.id !== folder.id).map((f) => (f.parentId === folder.id ? { ...f, parentId: folder.parentId } : f)));
    folderAfter = (folderId) => (folderId === folder.id ? folder.parentId : folderId);
    const above = new Set<string>();
    for (let p = folder.parentId; p && !above.has(p); p = lib.byId.get(p)?.parentId ?? null) above.add(p);
    headings = [...new Set([...above].flatMap((p) => lib.folderLists[p] ?? []))].sort();
  }
  const open = (covered: Set<string>, folderId: string | null) => folderId !== null && covered.has(folderId);
  const changed = lib.files.filter((f) => open(before, f.folderId) !== open(after, folderAfter(f.folderId)));
  if (changed.length > MOST_FILES) throw new ServiceError("invalid", `That changes who may open ${changed.length} files, more than a request here names: make it in Harbour. ${FILES_LINK()}`);
  return {
    folder,
    act: a.act,
    membersOnly: a.act === "members_only" && a.members_only === true,
    changed,
    parentId: folder.parentId,
    files: lib.files.filter((f) => f.folderId === folder.id).length,
    folders: kids.length,
    headings,
  };
}

/** The held call's pre-hold check: Website at Edit, then `folderPlan`. */
export async function assertFolderAccess(actor: Actor, id: string, body: Record<string, unknown>): Promise<FolderPlan> {
  assertSection(actor, "website", "write");
  if ((body as FolderArgs).act === "delete") await (await import("./site-media.js")).deletableFolder(id);
  return folderPlan(await fileLibrary(), id, body as FolderArgs);
}

/** Make the change, as the owner allowed (`setFolderMembersOnly`,
 *  `deleteFolder`), after the same checks again. */
export async function folderAccessForKey(actor: Actor, id: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const plan = await assertFolderAccess(actor, id, body);
  const media = await import("./site-media.js");
  if (plan.act === "delete") {
    const moved = await media.deleteFolder(actor, id);
    return { deleted: true, name: plan.folder.name, moved_files: moved.files, moved_folders: moved.folders, harbour_link: FILES_LINK() };
  }
  const f = await media.setFolderMembersOnly(actor, id, plan.membersOnly);
  return { changed: true, name: f.name, members_only: f.membersOnly, files_changed: plan.changed.length, harbour_link: FILES_LINK() };
}
