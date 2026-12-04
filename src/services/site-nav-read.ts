import { asc, eq, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { siteNavEntries, sitePages } from "../db/schema/index.js";
import { isPageDate, newestFirst } from "../lib/page-date.js";
import { normaliseSlug } from "../lib/site-blocks.js";
import { codedRouteName, navLabel, pageMenuName } from "../lib/site-nav.js";

/**
 * The parts of `site_nav_entries` that are NOT the top menu and NOT the section
 * rails: the footer, and the "Pages in this section" block.
 *
 * Apart from `services/site-nav.ts` only so the two could be built in
 * parallel: nothing here needs to be apart from `publicSections`, and the
 * caching rules are the same. Merge them when the tree settles.
 */

// ── The footer ──────────────────────────────────────────────────────────────

/** The footer as `Footer.astro` draws it: one list of pages, in the order the
 *  office put them in. `href` is null for a page not built yet, rendered as
 *  muted text rather than a dead link. */
export type PublicFooter = { links: [string, string | null][] };

const FOOTER_TTL_MS = 30_000;
let footerCache: { footer: PublicFooter; at: number } | null = null;

export function invalidateFooterCache(): void {
  footerCache = null;
}

/**
 * The footer, as the site renders it: ONE list.
 *
 * 🛑 NO ACTOR, AND CACHED, as `publicNav` and `publicSections` are: this runs
 * on every request an anonymous visitor makes. On any error it serves an empty
 * footer, and does not cache that.
 *
 * 🛑 THE PHONE FOOTER IS NOT HERE, because it is not a list: it is this list,
 * laid out for a narrow screen by `Footer.astro`.
 *
 * An UNPUBLISHED page's link is dropped by `chromeLinkIsLive` in the
 * component, where the offline-section filter also runs.
 */
export async function publicFooter(): Promise<PublicFooter> {
  // No caching under vitest, the rule settings.ts follows: integration tests
  // write this table directly and a TTL there serves the previous test's footer.
  if (!process.env.VITEST && footerCache && Date.now() - footerCache.at < FOOTER_TTL_MS) return footerCache.footer;
  try {
    const rows = await db
      .select({
        id: siteNavEntries.id,
        parentId: siteNavEntries.parentId,
        position: siteNavEntries.position,
        kind: siteNavEntries.kind,
        label: siteNavEntries.label,
        // A page is pointed at BY ID, so its address comes off the page row and
        // follows a move.
        slug: sql<string | null>`coalesce(${sitePages.slug}, ${siteNavEntries.target})`,
        // The draft's names where the page has none published, the rule the
        // tree follows (`entryRows` in site-nav.ts). An unpublished page's link
        // is dropped by `chromeLinkIsLive` before anybody sees it.
        pageTitle: sql<string | null>`coalesce(${sitePages.published}, ${sitePages.draft}) ->> 'title'`,
        pageHeading: sql<string | null>`coalesce(${sitePages.published}, ${sitePages.draft}) ->> 'heading'`,
      })
      .from(siteNavEntries)
      .leftJoin(sitePages, eq(sitePages.id, siteNavEntries.pageId))
      .where(eq(siteNavEntries.root, "footer"))
      // position then id, so two entries that somehow share a position still
      // come out in the same order on every render rather than flickering.
      .orderBy(asc(siteNavEntries.position), asc(siteNavEntries.id));

    // The footer's own level, in order: one list, nothing under it. A page link
    // is called what the page is called, a route keeps its own words
    // (`navLabel`).
    const links: [string, string | null][] = [];
    for (const row of rows) {
      if (row.parentId !== null || row.kind === "heading") continue;
      const name = !row.slug ? "" : row.kind === "page" ? pageMenuName(row.pageTitle, row.pageHeading, row.slug) : codedRouteName(row.slug);
      const label = navLabel({ kind: row.kind, label: row.label, name });
      if (label) links.push([label, row.slug ? `/${row.slug}` : null]);
    }

    const out = { links };
    if (!process.env.VITEST) footerCache = { footer: out, at: Date.now() };
    return out;
  } catch (e) {
    console.error("[site-nav] could not read the footer:", e);
    return { links: [] };
  }
}

// ── "Pages in this section" ─────────────────────────────────────────────────

/** One child of a hub page, as the block lists it. */
export type SectionPageLink = {
  label: string;
  href: string;
  /** The child page's standfirst, where it has one. A code route has none. */
  summary: string | null;
  /** The day the child page is dated, "2026-03-27", or null. A code route has
   *  none. */
  date: string | null;
};

/**
 * The children of ONE page, read out of the `menu` root.
 *
 * 🛑 THIS IS WHY THE BLOCK EXISTS: a hub page lists its children from the
 * tree rather than keeping a typed copy in its body, so the hub and its rail
 * cannot disagree.
 *
 * The `menu` root only: nothing on the public site is "in this section" of a
 * footer link.
 *
 * An UNPUBLISHED child is dropped here rather than by `chromeLinkIsLive`,
 * because the query already has the page row: same outcome, one join fewer.
 */
export async function sectionPages(path: string): Promise<SectionPageLink[]> {
  const slug = normaliseSlug(path);
  if (!slug) return [];
  try {
    const rows = await db
      .select({
        id: siteNavEntries.id,
        parentId: siteNavEntries.parentId,
        kind: siteNavEntries.kind,
        label: siteNavEntries.label,
        slug: sql<string | null>`coalesce(${sitePages.slug}, ${siteNavEntries.target})`,
        title: sql<string | null>`${sitePages.published} ->> 'title'`,
        heading: sql<string | null>`${sitePages.published} ->> 'heading'`,
        description: sql<string | null>`${sitePages.published} ->> 'description'`,
        date: sql<string | null>`${sitePages.published} ->> 'date'`,
        published: sql<boolean>`${sitePages.published} is not null`,
      })
      .from(siteNavEntries)
      .leftJoin(sitePages, eq(sitePages.id, siteNavEntries.pageId))
      .where(eq(siteNavEntries.root, "menu"))
      .orderBy(asc(siteNavEntries.position), asc(siteNavEntries.id));

    // 🛑 ONE ADDRESS, SEVERAL PLACES, SO THE FIRST ROW IS NOT AN ANSWER.
    // `/journal` is a level-0 section AND a cross-link under About →
    // Publications, and "Move to…" can put any entry in a second place. The
    // first row by (position, id) across every parent can be a cross-link, and a
    // hub's block would then list nothing.
    //
    // The hub is the entry that HAS the children: that is what "pages in this
    // section" names, and a cross-link out of a section is a leaf by
    // construction. Ties go to the SHALLOWEST, the one nearest the top menu,
    // and beyond that to the tree's own order, which `rows` already carries and
    // `sort` is stable over.
    const depthOf = (row: (typeof rows)[number]): number => {
      let depth = 0;
      let cursor: (typeof rows)[number] | undefined = row;
      const seen = new Set<string>();
      while (cursor?.parentId && !seen.has(cursor.id)) {
        seen.add(cursor.id);
        cursor = rows.find((r) => r.id === cursor!.parentId);
        depth += 1;
      }
      return depth;
    };
    const childrenOf = (id: string): number => rows.filter((r) => r.parentId === id).length;
    const [self] = rows
      .filter((r) => r.slug === slug)
      .sort((a, b) => childrenOf(b.id) - childrenOf(a.id) || depthOf(a) - depthOf(b));
    if (!self) return [];
    // 🛑 DATED PAGES NEWEST FIRST, THEN THE REST IN THE TREE'S ORDER: the News
    // section. No setting on the block says so: a date is what makes a page
    // news, so a section with dated pages lists them as news, and a hub with
    // none lists in the tree's order.
    const links = rows
      .filter((r) => r.parentId === self.id)
      .flatMap((r): SectionPageLink[] => {
        if (!r.slug) return [];
        // A code route is always live; an editable page has to be on the site.
        if (r.kind === "page" && !r.published) return [];
        const name = r.kind === "page" ? pageMenuName(r.title, r.heading, r.slug) : codedRouteName(r.slug);
        const label = navLabel({ kind: r.kind, label: r.label, name });
        if (!label) return [];
        // Checked again on the way OUT: the column is whatever JSON is stored,
        // and a malformed day must not reach the sort or the page.
        return [{ label, href: `/${r.slug}`, summary: r.description?.trim() || null, date: r.kind === "page" && isPageDate(r.date) ? r.date : null }];
      });
    return newestFirst(links);
  } catch (e) {
    console.error("[site-nav] could not list the pages under", path, e);
    return [];
  }
}
