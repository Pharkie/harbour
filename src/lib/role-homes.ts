// A role's HOME: the pages and the folders of the file library a role works in
// without holding the whole of Website. ONE rule, asked by the page gate and the
// library gates (services/site-pages.ts, services/site-media.ts), so a second
// role with a home is a row here and no second copy of the first one's code.
//
// Folders and pages are named by a SYSTEM KEY, never by name or address: what
// the system depends on is not the Society's to rename. A folder's key is
// `site_folders.system_key`, a page's `site_pages.system_key`; a migration sets
// each, and a folder with a key cannot be renamed, moved or deleted
// (services/site-media.ts `assertNotSystem`).
//
// Pure: client-safe, no db or env.

import { circularScoped, roleCan, type Who } from "./capabilities.js";

export type RoleHome = {
  /** Who holds it, asked of the capability and not the role's name, so a key
   *  lowered to nothing holds nothing. */
  holds: (who: Who) => boolean;
  /** Folders of the library the role may add to, change and delete in. */
  folderKeys: readonly string[];
  /** Pages (`site_pages.system_key`) the role may edit and publish. The
   *  Journal's pages are still named by address (`JOURNAL_PAGE_SLUGS`). */
  pageKeys: readonly string[];
  /** Whether the role also renames, re-covers, replaces and deletes files in its
   *  folders. The Journal admin ADDS to the Journal folder and no more (#1818);
   *  the rest of the library work there stays Website's. */
  manages: boolean;
  /** The folder an upload lands in when none is named: the one folder, or one
   *  by what the file is. */
  landing: (picture: boolean) => string;
};

export const ROLE_HOMES: readonly RoleHome[] = [
  // journal_admin: the Journal folder.
  { holds: (who) => roleCan(who, "journal", "write"), folderKeys: ["journal"], pageKeys: [], manages: false, landing: () => "journal" },
  // circular_editor: the back issues, and their covers.
  {
    holds: (who) => circularScoped(who, "write"),
    folderKeys: ["newsletter-archive", "newsletter-covers"],
    pageKeys: ["circular"],
    manages: true,
    landing: (picture) => (picture ? "newsletter-covers" : "newsletter-archive"),
  },
];

const heldBy = (who: Who): RoleHome[] => ROLE_HOMES.filter((h) => h.holds(who));

/** The system keys of the folders `who` works in: none for a role with no home. */
export const homeFolderKeys = (who: Who): string[] => heldBy(who).flatMap((h) => [...h.folderKeys]);

/** The system keys of the folders `who` may also rename, replace and delete files in. */
export const managedFolderKeys = (who: Who): string[] => heldBy(who).filter((h) => h.manages).flatMap((h) => [...h.folderKeys]);

/** The system keys of the pages `who` edits as their home's. */
export const homePageKeys = (who: Who): string[] => heldBy(who).flatMap((h) => [...h.pageKeys]);

/** Where an upload lands when no folder is named. Null for a role with no home,
 *  and for one holding two homes that disagree: that upload names its folder. */
export const homeLanding = (who: Who, picture: boolean): string | null => {
  const keys = new Set(heldBy(who).map((h) => h.landing(picture)));
  return keys.size === 1 ? [...keys][0]! : null;
};

/** True when `who` holds more than one home, so an upload with no folder is ambiguous. */
export const holdsSeveralHomes = (who: Who): boolean => heldBy(who).length > 1;

/** The system key of the Circular's page. */
export const CIRCULAR_PAGE_KEY = "circular";
