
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
