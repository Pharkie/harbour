// The folder TREE, assembled from flat rows. Pure and client-safe: the admin
// rail, every folder picker and the public document-list renderer all walk the
// same structure, so what nests on screen and what nests on the site cannot
// drift (docs/conventions.md, "Shared vocabulary lives in client-safe `lib/`").
//
// The database stores only `parent_id`. Everything here is defensive about bad
// pointers — a parent that no longer exists, or a cycle written by hand — and
// resolves them by lifting the folder to the root rather than dropping it: a
// folder that vanishes from every list is unfindable and so is everything in it.

export type FolderLike = { id: string; name: string; parentId: string | null; sortOrder: number };

export type FolderNode<T extends FolderLike> = T & {
  children: FolderNode<T>[];
  /** 0 at the root. */
  depth: number;
  /** Names from the root down to this folder, its own last. */
  path: string[];
};

const siblingOrder = (a: FolderLike, b: FolderLike): number =>
  a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, "en-GB");

/** parent_id, with self-references, dangling ids and cycles resolved to null. */
function effectiveParents(rows: FolderLike[]): Map<string, string | null> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const parentOf = new Map<string, string | null>();
  for (const r of rows) {
    parentOf.set(r.id, r.parentId !== null && r.parentId !== r.id && byId.has(r.parentId) ? r.parentId : null);
  }
  for (const r of rows) {
    const seen = new Set<string>();
    let cur: string | null = r.id;
    while (cur !== null) {
      if (seen.has(cur)) {
        // Revisited while walking up, so `cur` is inside a cycle. Rooting it
        // breaks the loop for every folder above it in this walk too.
        parentOf.set(cur, null);
        break;
      }
      seen.add(cur);
      cur = parentOf.get(cur) ?? null;
    }
  }
  return parentOf;
}

export function buildFolderTree<T extends FolderLike>(rows: T[]): FolderNode<T>[] {
  const parentOf = effectiveParents(rows);
  const childrenOf = new Map<string | null, T[]>();
  for (const r of rows) {
    const parent = parentOf.get(r.id) ?? null;
    const siblings = childrenOf.get(parent) ?? [];
    siblings.push(r);
    childrenOf.set(parent, siblings);
  }
  const build = (parent: string | null, depth: number, path: string[]): FolderNode<T>[] =>
    (childrenOf.get(parent) ?? [])
      .slice()
      .sort(siblingOrder)
      .map((r) => {
        const ownPath = [...path, r.name];
        return { ...r, depth, path: ownPath, children: build(r.id, depth + 1, ownPath) };
      });
  return build(null, 0, []);
}

/** The tree in reading order — what an indented list or a picker renders. */
export function flattenFolderTree<T extends FolderLike>(nodes: FolderNode<T>[]): FolderNode<T>[] {
  const out: FolderNode<T>[] = [];
  const walk = (list: FolderNode<T>[]): void => {
    for (const n of list) {
      out.push(n);
      walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

/** "Governance / Accounts / 2024" — what a picker shows so two folders called
 *  "2024" stay tellable apart. */
export const folderPathLabel = <T extends FolderLike>(node: FolderNode<T>): string => node.path.join(" / ");

/**
 * Files in this folder AND in everything under it.
 *
 * 🛑 The count beside a folder answers "is there anything in here", so it has to
 * count what is in here. Own-files-only reads **0** for a folder whose files all
 * live in its subfolders — which is exactly the folder somebody most needs to
 * open, and makes a nested library look empty from the outside.
 */
export const subtreeFileCount = <T extends FolderLike & { fileCount: number }>(node: FolderNode<T>): number =>
  node.fileCount + node.children.reduce((sum, child) => sum + subtreeFileCount(child), 0);

/** Every folder inside this one, to any depth. Does not include the folder itself. */
export function descendantFolderIds(rows: FolderLike[], id: string): Set<string> {
  const parentOf = effectiveParents(rows);
  const childrenOf = new Map<string | null, string[]>();
  for (const r of rows) {
    const parent = parentOf.get(r.id) ?? null;
    const siblings = childrenOf.get(parent) ?? [];
    siblings.push(r.id);
    childrenOf.set(parent, siblings);
  }
  const out = new Set<string>();
  const queue = [...(childrenOf.get(id) ?? [])];
  while (queue.length > 0) {
    const next = queue.pop()!;
    if (out.has(next)) continue;
    out.add(next);
    queue.push(...(childrenOf.get(next) ?? []));
  }
  return out;
}

/** Would putting `id` inside `newParentId` make the tree eat its own tail?
 *  True for the folder itself and for anything inside it. */
export function wouldCycle(rows: FolderLike[], id: string, newParentId: string | null): boolean {
  if (newParentId === null) return false;
  if (newParentId === id) return true;
  return descendantFolderIds(rows, id).has(newParentId);
}
