import { buildFolderTree, descendantFolderIds, flattenFolderTree, folderPathLabel } from "../lib/folder-tree";
import type { SiteFolderRow } from "../lib/site-files";
import type { TypeAheadItem } from "./TypeAhead";

// Every folder picker is the house TypeAhead over the same items: the FULL PATH
// as the label ("Governance / Accounts / 2024"), in tree order. The path is what
// keeps two folders called "2024" tellable apart, and it is what typing "acc"
// has to match for the picker to beat a nested dropdown.

export const folderPickerItems = (folders: SiteFolderRow[], exclude?: Set<string>): TypeAheadItem[] =>
  flattenFolderTree(buildFolderTree(folders))
    .filter((f) => !exclude?.has(f.id))
    .map((f) => ({ id: f.id, label: folderPathLabel(f) }));

/** The label the picker shows for a file's current folder. */
export const folderPathById = (folders: SiteFolderRow[], id: string | null): string => {
  if (!id) return "";
  const node = flattenFolderTree(buildFolderTree(folders)).find((f) => f.id === id);
  return node ? folderPathLabel(node) : "";
};

/** A folder plus everything inside it — what "this folder's contents" means to
 *  the public page, so previews must mean the same. */
export const folderSubtreeIds = (folders: SiteFolderRow[], id: string): Set<string> =>
  new Set([id, ...descendantFolderIds(folders, id)]);
