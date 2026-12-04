import { and, eq, isNull, sql } from "drizzle-orm";

import type { DbOrTx } from "../db/client.js";
import { siteNavEntries } from "../db/schema/index.js";
import { isUuid } from "../lib/site-blocks.js";
import { NAV_MAX_ITEMS, navDepthMax } from "../lib/site-nav.js";
import { MENU_PLACEMENT, NO_MENU_PLACEMENT } from "../lib/site-page-tree.js";
import { ServiceError } from "./authz.js";
import { invalidateNavCache, invalidateRailCache } from "./site-nav.js";

/**
 * Putting a newly created page into the tree.
 *
 * Apart from `services/site-nav.ts` for the reason `site-nav-read.ts` gives:
 * one table, two files, built in parallel. They belong together once the tree
 * settles.
 */

// ── Putting a new page in the tree ──────────────────────────────────────────

/**
 * File a newly created page at a place in the top menu's tree: the top menu
 * itself, a section, or a group inside one.
 *
 * 🛑 THE `menu` ROOT ONLY. The footer is a list of LINKS on its own screen,
 * Website → Footer, and a page is linked from it there; a place id that names
 * a footer entry is refused below rather than filed.
 *
 * 🛑 THE ENTRY IS MADE, AND THE PAGE STILL DOES NOT APPEAR UNTIL IT IS
 * PUBLISHED, with no second mechanism, because the site already has one.
 * `chromeLinkIsLive` (SiteLayout, Footer) drops a rail or footer link whose
 * page is not live, and `publicNav` drops an unpublished menu item. So a page
 * created here is in the navigation the office can see (Website → Navigation
 * draws it greyed) and in none of the navigation a visitor can see, and it
 * arrives the moment somebody presses Publish.
 *
 * 🛑 DEPTH IS CAPPED AT THREE, in the service, because `SectionSidebar.astro`
 * draws links and one level of groups and nothing deeper.
 *
 * Takes a transaction so the page and its place in the site are one act:
 * `createPage` claims a slug and inserts a row, and a page that exists with no
 * navigation is the orphan the picker exists to prevent.
 *
 * 🛑 UNLESS THAT IS THE ANSWER. "Other pages" is one of the picker's
 * places, for a page only the footer will link to, and it files nothing: the
 * Pages screen lists the page under that heading.
 */
export async function placePageInNav(tx: DbOrTx, pageId: string, place: string, menuLabel: string): Promise<void> {
  if (place === NO_MENU_PLACEMENT) return;
  const parentId = place === MENU_PLACEMENT ? null : place;
  if (parentId !== null && !isUuid(parentId)) throw new ServiceError("invalid", "That place in the site no longer exists");

  let parent: { id: string; parentId: string | null } | null = null;
  if (parentId) {
    const [row] = await tx
      .select({ id: siteNavEntries.id, parentId: siteNavEntries.parentId, root: siteNavEntries.root })
      .from(siteNavEntries)
      .where(eq(siteNavEntries.id, parentId))
      .limit(1);
    if (!row) throw new ServiceError("invalid", "That place in the site no longer exists");
    if (row.root !== "menu") throw new ServiceError("invalid", "A new page goes in the top menu or a section. The footer's links are on Website → Footer.");
    const [grandparent] = row.parentId
      ? await tx.select({ parentId: siteNavEntries.parentId }).from(siteNavEntries).where(eq(siteNavEntries.id, row.parentId)).limit(1)
      : [];
    // The parent's own depth, and therefore this page's: 1 at a root's level,
    // 2 inside a section, 3 inside a group.
    const depth = (row.parentId ? (grandparent?.parentId ? 3 : 2) : 1) + 1;
    if (depth > navDepthMax("menu")) {
      throw new ServiceError("invalid", "The site's navigation goes three levels deep. Pick a section or a group inside one.");
    }
    parent = row;
  }
  const root = "menu";

  // 🛑 THE CAP IS COUNTED BEFORE THE INSERT, AND OFF THE TREE: the menu is
  // level 0 of the `menu` root, the count `moveNavEntry` and `addNavEntry`
  // make.
  if (!parent) {
    const [full] = await tx
      .select({ items: sql<number>`count(*)::int` })
      .from(siteNavEntries)
      .where(and(eq(siteNavEntries.root, "menu"), isNull(siteNavEntries.parentId)));
    if ((full?.items ?? 0) >= NAV_MAX_ITEMS) {
      throw new ServiceError("invalid", `The top menu holds ${NAV_MAX_ITEMS} items. Take one out, or put this page in a section.`);
    }
  }

  const siblings = await tx
    .select({ position: siteNavEntries.position })
    .from(siteNavEntries)
    .where(and(eq(siteNavEntries.root, root), parent ? eq(siteNavEntries.parentId, parent.id) : isNull(siteNavEntries.parentId)))
    .orderBy(sql`${siteNavEntries.position} desc`)
    .limit(1);

  await tx.insert(siteNavEntries).values({
    root,
    parentId: parent?.id ?? null,
    position: (siblings[0]?.position ?? -1) + 1,
    kind: "page",
    pageId,
    // 🛑 A LABEL IS WRITTEN, UNCAPPED. A page entry is called its page's name
    // (`navLabel`) and falls back to this, and the previous version reads it
    // alone. `NAV_LABEL_MAX` is a HEADER layout cap; a rail is a column, and the
    // cap would cut "Information for contributors" to "Information for contribu".
    label: menuLabel.replace(/\s+/g, " ").trim() || null,
  });

  // A level-0 MENU entry IS the top menu, so the header follows this insert and
  // its cached copy is dropped. (A visitor sees nothing until the page is
  // published: `publicNav` drops an unpublished target.)
  if (!parent) invalidateNavCache();
  invalidateRailCache();
}
