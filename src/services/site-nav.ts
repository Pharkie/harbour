import { and, asc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { siteNavEntries, sitePages } from "../db/schema/index.js";
import { bodyListsSectionPages } from "../lib/page-body.js";
import { isPageDate } from "../lib/page-date.js";
import { isUuid, normaliseSlug } from "../lib/site-blocks.js";
import {
  NAV_CODED_ROUTES,
  NAV_LABEL_MAX,
  NAV_MAX_ITEMS,
  codedRouteName,
  isRequiredFooterPage,
  navDepthMax,
  navEntryHolds,
  navLabel,
  navRootLabel,
  navTrail,
  pageMenuName,
  type NavItemView,
  type NavPlacement,
  type NavSectionNode,
  type NavTarget,
  type NavTrailNode,
  type NavTreeEntry,
  type PublicNavItem,
  type RailEntry,
  type RailLink,
} from "../lib/site-nav.js";
import { planAddresses, type AddressChange, type AddressNode } from "../lib/page-address.js";
import { recordAudit } from "./audit.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { assertAddressesFree, auditAddresses, invalidateLivePathsCache, writeAddresses, type DroppedForward } from "./site-addresses.js";
import { invalidateFooterCache } from "./site-nav-read.js";

// The site's whole navigation (the top menu, the section rails and the footer)
// as one tree in `site_nav_entries`. See src/lib/site-nav.ts for the cap and
// the label rules.
//
// Two readers with two different needs. `publicNav` and `publicSections` run on
// every page render, so they are cached and take no actor.
// Everything else is the admin screen and goes through the website capability.

/**
 * One row's worth of tree, whichever kind of target it holds. Selected as
 * expressions rather than `select()` so a page's whole `published` body never
 * crosses the wire for a screen showing its name.
 */
const entryRows = (where?: SQL) =>
  db
    .select({
      id: siteNavEntries.id,
      root: siteNavEntries.root,
      parentId: siteNavEntries.parentId,
      position: siteNavEntries.position,
      kind: siteNavEntries.kind,
      pageId: siteNavEntries.pageId,
      target: siteNavEntries.target,
      label: siteNavEntries.label,
      pageSlug: sitePages.slug,
      // Both names, because `pageMenuName` picks the shorter (see its note).
      //
      // 🛑 THE PUBLISHED NAME, OR THE DRAFT'S WHERE THERE IS NONE. A page entry is
      // called what its page is called (`navLabel`), and an unpublished page has
      // no published name. The public readers drop an unpublished page's link
      // anyway, so the draft's name only ever reaches the admin.
      pageTitle: sql<string | null>`coalesce(${sitePages.published}, ${sitePages.draft}) ->> 'title'`,
      pageHeading: sql<string | null>`coalesce(${sitePages.published}, ${sitePages.draft}) ->> 'heading'`,
      // `published is not null` is the live test, NOT `published_at`: taking a
      // page offline clears the snapshot and deliberately keeps the date, which
      // is the only thing separating "taken down" from "never put up".
      pagePublished: sql<boolean>`${sitePages.published} is not null`,
      // The day a dated page is dated (lib/page-date.ts), which takes it out of
      // the rail when the page above it lists it: `publicSections`.
      pageDate: sql<string | null>`${sitePages.published} ->> 'date'`,
    })
    .from(siteNavEntries)
    .leftJoin(sitePages, eq(sitePages.id, siteNavEntries.pageId))
    .where(where)
    // position then id, so two entries that somehow share a position still come
    // out in the same order on every render rather than flickering between them.
    .orderBy(asc(siteNavEntries.position), asc(siteNavEntries.id));

type EntryRow = Awaited<ReturnType<typeof entryRows>>[number];

/** What an entry points at, and what that thing is called. Null on a heading,
 *  which has no target, and on a page row that has gone. */
function targetOf(row: EntryRow): { slug: string; name: string; published: boolean } | null {
  if (row.kind === "heading") return null;
  if (row.pageId) {
    if (!row.pageSlug) return null;
    return { slug: row.pageSlug, name: pageMenuName(row.pageTitle, row.pageHeading, row.pageSlug), published: row.pagePublished };
  }
  if (!row.target) return null;
  return { slug: row.target, name: codedRouteName(row.target), published: true };
}

/** The label the navigation shows here: a page's own name, or a route's or a
 *  heading's own words (`navLabel`). */
const labelOf = (row: EntryRow): string => navLabel({ kind: row.kind, label: row.label, name: targetOf(row)?.name ?? "" });

/**
 * A page in the top menu is drawn under its own name (`pageMenuName`), so the
 * header's one-row cap (`NAV_LABEL_MAX`) is held on that name wherever a page
 * reaches level 0 of the menu or is published while it sits there. A rail and
 * the footer are columns and take any length. A code route's name is fixed and
 * short, so only a page is checked.
 */
export function assertFitsTopMenu(name: string): void {
  if (name.length <= NAV_LABEL_MAX) return;
  throw new ServiceError(
    "invalid",
    `“${name}” is too long for the top menu. Make the page heading or the browser tab title ${NAV_LABEL_MAX} characters or fewer.`,
  );
}

/** The rows as `navTrail` reads them — id, parent, root and the words on
 *  screen. */
const trailNodes = (rows: readonly EntryRow[]): NavTrailNode[] =>
  rows.map((r) => ({ id: r.id, parentId: r.parentId, root: r.root, label: labelOf(r) }));

/** What a destination is CALLED, for an audit line. */
const placeLabel = (rows: readonly EntryRow[], root: "menu" | "footer", parentId: string | null): string => {
  const parent = parentId ? rows.find((r) => r.id === parentId) : null;
  return parent ? labelOf(parent) : navRootLabel(root);
};

/**
 * The top menu's own level — the `menu` root's first-level entries.
 *
 * Narrow rather than a filter over the whole tree because this is the hottest
 * read in the application: `publicNav` runs on every page render an anonymous
 * visitor makes, and the tree it sits in is fifty rows of rails and footer it
 * has no use for.
 */
const menuLevelRows = () => entryRows(and(eq(siteNavEntries.root, "menu"), isNull(siteNavEntries.parentId)));

// ── The public read ─────────────────────────────────────────────────────────

let navCache: { items: PublicNavItem[]; at: number } | null = null;
const NAV_TTL_MS = 30_000;

function invalidateNavCache(): void {
  navCache = null;
}

/**
 * The menu, as the header renders it.
 *
 * 🛑 NO ACTOR, AND CACHED: this runs on every request an anonymous visitor
 * makes. On any error it serves no menu, and does not cache that, so the next
 * request asks again.
 *
 * 🛑 AN UNPUBLISHED PAGE IS DROPPED, and that is how one leaves the menu: the
 * entry keeps its place in the tree, the header stops drawing it, and Publish
 * puts it back where it was, rail and all. `unpublishPage` clears the caches,
 * so the link does not 404 for a TTL.
 */
export async function publicNav(): Promise<PublicNavItem[]> {
  // No caching under vitest: integration tests write this table directly, and a
  // TTL there serves the previous test's menu — the failure then blames
  // whichever test happens to run second (the rule settings.ts follows).
  if (!process.env.VITEST && navCache && Date.now() - navCache.at < NAV_TTL_MS) return navCache.items;
  try {
    const rows = await menuLevelRows();
    const items: PublicNavItem[] = [];
    for (const row of rows) {
      const target = targetOf(row);
      if (!target || !target.published) continue;
      const label = navLabel({ kind: row.kind, label: row.label, name: target.name });
      if (!label) continue; // a nameless item is not a menu item
      items.push({ href: `/${target.slug}`, label });
    }
    const out = items.slice(0, NAV_MAX_ITEMS);
    if (!process.env.VITEST) navCache = { items: out, at: Date.now() };
    return out;
  } catch (e) {
    console.error("[site-nav] could not read the menu:", e);
    return [];
  }
}

// ── The section rails ───────────────────────────────────────────────────────

/**
 * A section of the site: a top-menu entry that has children, and therefore a
 * left rail.
 *
 * `paths` is every address the section claims, so that landing on one draws
 * this rail and marks this item in the header. Cross-links out are excluded.
 */
export type PublicSection = {
  /** The section's own address, e.g. "/about". */
  href: string;
  /** What the TOP MENU calls it — "About", "Journal". Not what the rail calls
   *  itself, which is chrome copy (SECTION_CHROME in lib/site-nav.ts). */
  label: string;
  paths: readonly string[];
  rail: readonly RailEntry[];
  /** A page the section owns and its rail does not draw, a News item, keyed
   *  by its address, to the address of the rail entry that lists it. The rail
   *  marks that entry on the item's page. */
  listed: Readonly<Record<string, string>>;
};

const RAIL_TTL_MS = 30_000;
let railCache: { sections: PublicSection[]; at: number } | null = null;

function invalidateRailCache(): void {
  railCache = null;
}

/** EXACT paths, not prefixes: an article and a single issue keep their own
 *  layouts, which carry rails of their own. */
function ownedPathsOf(rail: readonly RailEntry[]): string[] {
  return rail.flatMap((e) =>
    // A group whose hub has gone claims its children's addresses and no address
    // of its own — there is no page left at the heading to claim one.
    "items" in e ? [...(e.href ? [e.href] : []), ...e.items.filter((s) => !s.external).map((s) => s.href)] : [e.href],
  );
}

/**
 * Every address this section claims: its own, and the rail's.
 *
 * 🛑 ITS OWN ADDRESS IS NOT THE RAIL'S TO GIVE. The rail's first entry may be
 * a self-link ("About the <short name> → /about") that the office can move, hide or
 * delete, and the section must not lose its rail with it. A level-0 entry WITH
 * CHILDREN is a section (docs/site-navigation.md, step 5), so its address
 * belongs to it whether or not the rail repeats it.
 */
function sectionPaths(href: string, rail: readonly RailEntry[], listed: readonly string[] = []): string[] {
  return [...new Set([href, ...ownedPathsOf(rail), ...listed])];
}

/**
 * Of these entries, the ones whose page LISTS the pages under it: its published
 * body places "Pages in this section". Asked only about the parents of dated
 * pages, so a menu with nothing dated in it costs no query.
 */
async function entriesListingTheirPages(parents: readonly { id: string; pageId: string | null }[]): Promise<Set<string>> {
  const pageIds = [...new Set(parents.flatMap((p) => (p.pageId ? [p.pageId] : [])))];
  if (!pageIds.length) return new Set();
  const bodies = await db
    .select({ id: sitePages.id, body: sql<string | null>`${sitePages.published} ->> 'body'` })
    .from(sitePages)
    .where(inArray(sitePages.id, pageIds));
  const listing = new Set(bodies.filter((b) => b.body && bodyListsSectionPages(b.body)).map((b) => b.id));
  return new Set(parents.filter((p) => p.pageId && listing.has(p.pageId)).map((p) => p.id));
}

/**
 * Every section of the site, with its rail, as the public site draws it.
 *
 * 🛑 NO ACTOR, AND CACHED, as `publicNav` is. On any error it serves no
 * sections, and does not cache that.
 */
export async function publicSections(): Promise<PublicSection[]> {
  // No caching under vitest, the rule settings.ts follows: integration tests
  // write this table directly and a TTL there serves the previous test's tree.
  if (!process.env.VITEST && railCache && Date.now() - railCache.at < RAIL_TTL_MS) return railCache.sections;
  try {
    // 🛑 THE TARGET'S NAME IS READ, NOT THE ENTRY'S LABEL. A page is pointed at
    // by ID, so its address and its name come off the page row and follow a
    // move; `labelOf` reads the page's own name (`navLabel`).
    const rows = (await entryRows(eq(siteNavEntries.root, "menu"))).map((r) => ({
      id: r.id,
      parentId: r.parentId,
      slug: targetOf(r)?.slug ?? null,
      label: labelOf(r),
      pageId: r.pageId,
      dated: !!r.pageId && isPageDate(r.pageDate),
    }));

    const childrenOf = (parentId: string | null) => rows.filter((r) => r.parentId === parentId);
    // 🛑 A DATED PAGE IS LISTED ON THE PAGE ABOVE IT, NOT DRAWN IN THE RAIL.
    // The News page lists them newest first with their dates, where a rail line
    // per press release would grow without end. The date is what makes a page
    // news, the rule `sectionPages` sorts by; there is no setting.
    //
    // 🛑 ONLY WHERE THE PAGE ABOVE LISTS ITS PAGES. A date on a page whose
    // parent does not place "Pages in this section" would otherwise take it off
    // every route a reader has to it, so there it stays in the rail. And a
    // dated page with pages of its own under it stays too, for the same reason.
    //
    // It keeps its place in the SECTION: its address stays in `paths`, so its
    // page draws this rail and the header marks this section, and `listed`
    // says which entry to mark instead of it.
    const parentOf = (r: (typeof rows)[number]) => rows.find((p) => p.id === r.parentId);
    const lists = await entriesListingTheirPages(rows.filter((r) => r.dated).flatMap((r) => parentOf(r) ?? []));
    const listedAbove = (r: (typeof rows)[number]): boolean => r.dated && !!r.slug && !!r.parentId && lists.has(r.parentId);
    // A top-level entry with no address is a heading, which the footer has and
    // the menu does not. The predicate is written out because `.filter` alone
    // does not narrow `slug` away from null.
    const tops = rows.filter((r) => r.parentId === null).filter((r): r is (typeof rows)[number] & { slug: string } => !!r.slug);
    // A cross-link is DERIVED, not stored: an entry whose target is already
    // claimed by another top-level section is a link OUT by definition, so the
    // flag `external: true` carried by hand cannot be set wrongly here.
    const sectionHrefs = new Set(tops.map((t) => `/${t.slug}`));

    const sections: PublicSection[] = [];
    for (const top of tops) {
      const entries = childrenOf(top.id);
      if (!entries.length) continue; // a menu item without children is not a section
      const rail: RailEntry[] = [];
      const listed: Record<string, string> = {};
      for (const entry of entries) {
        if (!entry.label) continue;
        const items = childrenOf(entry.id).flatMap((c): RailLink[] => {
          if (!c.slug || !c.label) return [];
          const href = `/${c.slug}`;
          if (listedAbove(c) && entry.slug) {
            listed[href] = `/${entry.slug}`;
            return [];
          }
          return [sectionHrefs.has(href) ? { label: c.label, href, external: true } : { label: c.label, href }];
        });
        if (listedAbove(entry) && !items.length) {
          listed[`/${entry.slug}`] = `/${top.slug}`;
          continue;
        }
        // 🛑 A SLUGLESS ENTRY IS A HEADING, AND ITS CHILDREN STAY ON THE SITE.
        // `releasePageFromNav` turns a deleted hub into exactly this shape, so
        // skipping it would take the hub's pages off the rail in silence.
        // `publicFooter` and `SectionSidebar.astro` draw a headingless group the
        // same way.
        //
        // A heading over NOTHING is still nothing: no link, no children, no row.
        if (!entry.slug) {
          if (items.length) rail.push({ label: entry.label, items });
          continue;
        }
        const self: RailLink = { label: entry.label, href: `/${entry.slug}` };
        rail.push(items.length ? { ...self, items } : self);
      }
      if (rail.length) sections.push({ href: `/${top.slug}`, label: top.label, paths: sectionPaths(`/${top.slug}`, rail, Object.keys(listed)), rail, listed });
    }

    if (!process.env.VITEST) railCache = { sections, at: Date.now() };
    return sections;
  } catch (e) {
    console.error("[site-nav] could not read the section rails:", e);
    return [];
  }
}

/**
 * The section a page belongs to, and the rail entry to mark on it.
 *
 * 🛑 THE LAST SECTION TO CLAIM THE PATH WINS, in the tree's own order, so a
 * page claimed by two sections belongs to the later one and the office can
 * settle it by moving the entry. (Nothing is claimed twice: an entry has one
 * parent, and the only path in two rails is /journal, which is a cross-link out
 * of About and therefore not owned by it.)
 *
 * `within` is for a page no rail lists and no entry points at, an issue of the
 * journal: it names the entry that lists the page (`/journal/issues`), the page
 * takes that entry's section, and the rail marks that entry. A page the rail
 * leaves out on purpose, a News item, finds its entry in `listed` instead.
 *
 * Pure: SiteLayout draws the frame from it and ProseLayout the head, from the
 * same cached `publicSections()`, so the two cannot disagree.
 */
export function sectionOfPage(
  sections: readonly PublicSection[],
  path: string,
  within?: string,
): { section: PublicSection; marked?: string } | null {
  const owner = (p: string) => sections.reduce<PublicSection | null>((found, s) => (s.paths.includes(p) ? s : found), null);
  const own = owner(path);
  if (own) return { section: own, marked: own.listed[path] };
  const listing = within ? owner(within) : null;
  return listing ? { section: listing, marked: within } : null;
}

/**
 * Take a page out of the tree, on its way to being deleted.
 *
 * 🛑 THE FK IS `on delete restrict`, so without this a delete would surface as
 * a raw database error. A rail or footer entry goes quietly, as a rail drops a
 * dead link (`chromeLinkIsLive`); the top menu's refusal (`assertNotInNav`)
 * runs first.
 *
 * 🛑 A GROUP OUTLIVES ITS HUB, which is why this is not one `delete`. An entry
 * with children turns INTO a plain heading instead of cascading them away:
 * deleting /about/governance leaves the Constitution and the policies under a
 * heading, which `publicSections` draws as a group with no link.
 */
export async function releasePageFromNav(tx: DbOrTx, pageId: string, fallbackLabel: string): Promise<void> {
  await tx
    .update(siteNavEntries)
    .set({ kind: "heading", pageId: null, label: sql`coalesce(${siteNavEntries.label}, ${fallbackLabel})`, updatedAt: new Date() })
    .where(and(eq(siteNavEntries.pageId, pageId), sql`exists (select 1 from site_nav_entries c where c.parent_id = ${siteNavEntries.id})`));
  await tx.delete(siteNavEntries).where(eq(siteNavEntries.pageId, pageId));
  invalidateRailCache();
  // The footer is a root of the same tree, so a page leaving it changes what
  // `publicFooter` serves — and that cache is not `invalidateRailCache`'s.
  invalidateFooterCache();
}

/** A page moving takes its entries with it — they point at the ROW — but the
 *  cached rails still hold the old address. */
export { invalidateRailCache };

// ── Where a page lives ──────────────────────────────────────────────────────

/** A row as `lib/page-address.ts` reads it. */
const addressNode = (r: EntryRow): AddressNode => ({ id: r.id, parentId: r.parentId, kind: r.kind, pageId: r.pageId, slug: targetOf(r)?.slug ?? null });

/**
 * The top menu's tree, for working out where a page lives.
 *
 * 🛑 THE MENU ONLY. An address follows where a page sits in the MENU; the
 * footer is a list of links to pages that live elsewhere, and a page linked
 * from it has not moved anywhere.
 */
export async function menuAddressNodes(): Promise<AddressNode[]> {
  return (await entryRows())
    .filter((r) => r.root === "menu")
    .map(addressNode);
}

// ── The whole tree, for the admin ───────────────────────────────────────────

export async function listNavTree(actor: Actor): Promise<NavTreeEntry[]> {
  assertSection(actor, "website", "read");
  return navTreeEntries();
}

/** The whole tree as `listNavTree` gives it, with no gate: for a caller that
 *  has gated first, or shows it only to someone who has (an agent's hold,
 *  services/agent-menu.ts). */
export async function navTreeEntries(): Promise<NavTreeEntry[]> {
  const rows = await entryRows();

  return rows.map((r) => {
    const target = targetOf(r);
    return {
      id: r.id,
      root: r.root,
      parentId: r.parentId,
      position: r.position,
      kind: r.kind,
      pageId: r.pageId,
      slug: target?.slug ?? null,
      // The page's own name, or a route's or a heading's own words — the rule
      // every public reader follows, so the screen shows the words the site
      // shows.
      label: labelOf(r),
      required: isRequiredFooterPage(target?.slug),
      published: r.pageId ? r.pagePublished : true,
    };
  });
}

// ── The admin read ──────────────────────────────────────────────────────────

/**
 * The top menu as the admin edits it: the `menu` root's first level, in order.
 */
export async function listNav(actor: Actor): Promise<NavItemView[]> {
  assertSection(actor, "website", "read");
  const rows = await menuLevelRows();
  const out: NavItemView[] = [];
  for (const row of rows) {
    const target = targetOf(row);
    if (!target) continue;
    // A page carries no words of its own (`navLabel`), so its `label` is null:
    // "show the name".
    out.push({ id: row.id, pageId: row.pageId, slug: target.slug, name: target.name, label: row.kind === "page" ? null : row.label, published: target.published });
  }
  return out;
}

/**
 * Everything the menu may be pointed at: every published editable page, plus
 * the code routes on the hand-kept list.
 *
 * 🛑 PUBLISHED ONLY. Offering a draft would put a page in the menu that the
 * header then does not draw, and nobody would know why. From the other end, a
 * page unpublished while it is in the menu simply stops being drawn there
 * (`publicNav`).
 */
export async function navTargets(actor: Actor): Promise<NavTarget[]> {
  assertSection(actor, "website", "read");
  const pages = await db
    .select({
      id: sitePages.id,
      slug: sitePages.slug,
      title: sql<string | null>`${sitePages.published} ->> 'title'`,
      heading: sql<string | null>`${sitePages.published} ->> 'heading'`,
    })
    .from(sitePages)
    .where(sql`${sitePages.published} is not null`)
    .orderBy(asc(sitePages.slug));

  const targets: NavTarget[] = pages.map((p) => ({ pageId: p.id, slug: p.slug, name: pageMenuName(p.title, p.heading, p.slug) }));
  for (const slug of NAV_CODED_ROUTES) targets.push({ pageId: null, slug, name: codedRouteName(slug) });
  return targets.sort((a, b) => a.name.localeCompare(b.name));
}

// ── The write ───────────────────────────────────────────────────────────────

/**
 * One item of the top menu as a caller sends it: WHICH page or route, and
 * nothing about what to call it. The menu shows a page's own name, and a label
 * sent here would be a second way to rename the page.
 */
export type NavItemInput = { pageId?: string | null; slug?: string | null };

/** How a level-0 entry is matched to an incoming item: the page it points at,
 *  or the route's address. Two entries never share one. */
const menuKey = (e: { pageId: string | null; target: string | null }): string => e.pageId ?? `/${e.target}`;

/**
 * Set the whole top menu: which items, and in what order.
 *
 * THE WHOLE LIST, not add/remove/reorder as three verbs. The menu is one short
 * ordered list, and three endpoints would let the order and the contents
 * disagree halfway through somebody dragging a row.
 *
 * 🛑 IT RECONCILES; IT DOES NOT REPLACE. A delete-and-reinsert would drop the
 * level-0 entry of every section the new list does not hold, and
 * `parent_id … on delete cascade` would take that section's rail with it.
 *
 * 🛑 SO A SECTION CANNOT BE DROPPED FROM THE MENU, and the refusal is the
 * rail's guarantee: the answer to "drop About" is "move it", an act the screen
 * has. An entry carrying NOTHING below it is deleted.
 *
 * 🛑 IT NEVER WRITES `label`. A route already in the menu keeps its words, a
 * page has none that are read, and an item added here is called what its
 * target is called.
 */
export async function setNav(actor: Actor, items: NavItemInput[]): Promise<NavItemView[]> {
  assertSection(actor, "website", "write");

  if (items.length > NAV_MAX_ITEMS) {
    throw new ServiceError("invalid", `The menu holds ${NAV_MAX_ITEMS} items. Take one out before adding another.`);
  }

  // Resolve every item BEFORE writing anything, so a menu is never left half
  // replaced by a bad row at position five.
  const resolved: { pageId: string | null; slug: string | null }[] = [];
  const seen = new Set<string>();
  const pageRows = await menuPageRows();
  const pageById = new Map(pageRows.map((p) => [p.id, p]));
  // The level as it stands, and which of its entries have anything under them.
  const existing = await menuLevelRows();
  // 🛑 A PAGE ALREADY IN THE MENU STAYS, ON THE SITE OR NOT. Unpublishing a
  // top-menu page leaves its entry in place (`unpublishPage`), and the screen
  // sends the whole level back on every add and reorder, so refusing it here
  // would make the menu uneditable. Only a page NEW to the level must be live.
  const atLevel = new Set(existing.flatMap((e) => (e.pageId ? [e.pageId] : [])));
  const onSite = new Set(pageRows.filter((p) => p.published).map((p) => p.id));

  for (const item of items) {
    if (item.pageId) {
      if (!isUuid(item.pageId)) throw new ServiceError("invalid", "That page no longer exists");
      // One message for "gone" and "not on the site": both mean the menu cannot
      // point at it, and the picker only ever offered published pages, so this
      // is somebody else's edit landing between the load and the save.
      const page = pageById.get(item.pageId);
      if (!page || !(onSite.has(item.pageId) || atLevel.has(item.pageId))) {
        throw new ServiceError("invalid", "One of those pages isn't on the site any more. Reload and try again.");
      }
      if (!atLevel.has(item.pageId)) assertFitsTopMenu(pageMenuName(page.title, page.heading, page.slug));
      if (seen.has(item.pageId)) throw new ServiceError("invalid", "That page is already in the menu.");
      seen.add(item.pageId);
      resolved.push({ pageId: item.pageId, slug: null });
      continue;
    }
    const slug = normaliseSlug(item.slug ?? "");
    if (!slug) throw new ServiceError("invalid", "Every menu item needs a page");
    // 🛑 Checked against the hand-kept list, never against "is it a real route".
    // A menu item is a place the Society sends people, and `/welcome/step` is a
    // real route that would be nonsense in the main menu.
    if (!NAV_CODED_ROUTES.includes(slug)) throw new ServiceError("invalid", `/${slug} can't be put in the menu`);
    if (seen.has(slug)) throw new ServiceError("invalid", "That page is already in the menu.");
    seen.add(slug);
    resolved.push({ pageId: null, slug });
  }

  // Guarded on the level being non-empty: `in ()` with no values is not an
  // empty result but a uuid Postgres refuses to parse, and the failure lands on
  // the first save against a database whose menu has not been seeded.
  const parented = new Set(
    existing.length
      ? (
          await db
            .selectDistinct({ parentId: siteNavEntries.parentId })
            .from(siteNavEntries)
            .where(
              inArray(
                siteNavEntries.parentId,
                existing.map((e) => e.id),
              ),
            )
        ).flatMap((r) => (r.parentId ? [r.parentId] : []))
      : [],
  );

  // Matched BEFORE the transaction opens, so a bad row cannot leave the menu
  // half rewritten and so the whole plan is one pass over rows already read.
  const spare = new Map(existing.map((e) => [menuKey(e), e] as const));
  const plan = resolved.map((r) => {
    const key = r.pageId ?? `/${r.slug}`;
    const match = spare.get(key);
    spare.delete(key);
    return { ...r, position: 0, id: match?.id ?? null };
  });

  // What left the menu. A row with anything under it is a SECTION, and dropping
  // it would cascade its rail away — so it is refused, naming the act that does
  // work ("Move to…" on its row).
  const leaving = [...spare.values()].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  const held = leaving.find((e) => parented.has(e.id));
  if (held) {
    throw new ServiceError(
      "invalid",
      `“${labelOf(held)}” has pages under it, so it can't just leave the menu. Move it somewhere else instead.`,
    );
  }

  // The level is renumbered 0..n-1 from the list given, because the list IS the
  // order.
  plan.forEach((p, i) => (p.position = i));

  // ONE TRANSACTION. A half-applied reconcile would leave the site with a menu
  // nobody chose, which is the worst outcome this screen can produce.
  await db.transaction(async (tx) => {
    for (const p of plan) {
      if (p.id) {
        await tx
          .update(siteNavEntries)
          .set({ position: p.position, updatedAt: new Date() })
          .where(eq(siteNavEntries.id, p.id));
        continue;
      }
      await tx.insert(siteNavEntries).values({
        root: "menu",
        parentId: null,
        position: p.position,
        kind: p.pageId ? "page" : "route",
        pageId: p.pageId,
        target: p.slug,
      });
    }
    // What is left over is what left the menu, and it is carrying nothing —
    // the refusal above is the reason that is true.
    for (const gone of leaving) await tx.delete(siteNavEntries).where(eq(siteNavEntries.id, gone.id));
  });
  invalidateNavCache();
  // The rails follow the menu: a section leaving it or coming back changes what
  // `publicSections` reads.
  invalidateRailCache();

  // The menu as it reads after the save, in order, by ADDRESS rather than page
  // id, so the audit line says what the menu became without a lookup.
  const trail = resolved.map((r) => `/${r.pageId ? pageById.get(r.pageId)?.slug : r.slug}`);
  await recordAudit({ actor, action: "website.menu_changed", subjectLabel: "Top menu", detail: { menu: trail } });
  return listNav(actor);
}

const menuPageRows = () =>
  db
    .select({
      id: sitePages.id,
      slug: sitePages.slug,
      published: sql<boolean>`${sitePages.published} is not null`,
      title: sql<string | null>`${sitePages.published} ->> 'title'`,
      heading: sql<string | null>`${sitePages.published} ->> 'heading'`,
    })
    .from(sitePages);

// ── The rest of the tree's writes ───────────────────────────────────────────
//
// 🛑 ONE ACT, ONE REQUEST, and no Save button anywhere on the screen: the
// change IS the save, as with the section on/offline switch beside it. A drag
// that takes effect in one part of the list and waits for a button in another
// would be two save models in one list.
//
// Each of these returns the WHOLE tree, so the screen re-reads the server's
// answer rather than patching its own copy.

/** Everything under an entry, at any depth. */
function descendantsOf(rows: readonly EntryRow[], id: string): string[] {
  return rows.filter((r) => r.parentId === id).flatMap((c) => [c.id, ...descendantsOf(rows, c.id)]);
}

/** 1 for a first-level entry, 2 for a rail entry, 3 for one inside a group. */
function depthOf(rows: readonly EntryRow[], entry: EntryRow): number {
  let depth = 1;
  let cursor: EntryRow | undefined = entry;
  const seen = new Set<string>();
  while (cursor?.parentId && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    cursor = rows.find((r) => r.id === cursor!.parentId);
    depth += 1;
  }
  return depth;
}

/** How many levels an entry occupies including itself — 1 for a leaf. */
function heightOf(rows: readonly EntryRow[], id: string): number {
  const kids = rows.filter((r) => r.parentId === id);
  return kids.length ? 1 + Math.max(...kids.map((k) => heightOf(rows, k.id))) : 1;
}

const GONE = "That entry has gone. Reload and try again.";

async function entryOr404(id: string): Promise<{ rows: EntryRow[]; entry: EntryRow }> {
  if (!isUuid(id)) throw new ServiceError("invalid", GONE);
  const rows = await entryRows();
  const entry = rows.find((r) => r.id === id);
  if (!entry) throw new ServiceError("invalid", GONE);
  return { rows, entry };
}

// ── The pages the footer has to keep ────────────────────────────────────────

/**
 * Every required page (Privacy, Terms) the footer actually DRAWS in this tree,
 * by address, with what it is called there.
 *
 * 🛑 WHAT IS DRAWN, NEVER A ROW. A row that exists proves nothing: an entry
 * under a footer link is stored and invisible.
 */
function requiredFooterPagesDrawn(rows: readonly EntryRow[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const row of rows) {
    const slug = targetOf(row)?.slug;
    if (!slug || !isRequiredFooterPage(slug)) continue;
    if (!drawnInFooter(row)) continue;
    if (!out.has(slug)) out.set(slug, labelOf(row) || slug);
  }
  return out;
}

/**
 * Does `publicFooter` actually put this row on the page?
 *
 * 🛑 THE FOOTER'S OWN LEVEL, NOT "IN THE FOOTER ROOT". The footer draws one
 * list and nothing under it, so a row below that level is stored and invisible.
 */
function drawnInFooter(row: EntryRow): boolean {
  return row.root === "footer" && row.parentId === null && row.kind !== "heading";
}

/**
 * Refuse an act that would take Privacy or Terms off the footer.
 *
 * Privacy and Terms are footer-only, and footer-only is a promise about
 * reachability: reordering and rewording stand, making them unreachable does
 * not.
 *
 * 🛑 A REGRESSION, NOT A STATE. It compares before with after rather than
 * asserting a shape: it never refuses an act on a database where the page is
 * already off the footer (the office can still tidy up); it catches every route
 * out at once (into the menu, under another link, out of the navigation)
 * without a rule per verb; and the act it names is the one just performed.
 */
function assertRequiredFooterPagesKept(before: readonly EntryRow[], after: readonly EntryRow[]): void {
  const kept = requiredFooterPagesDrawn(after);
  for (const [slug, label] of requiredFooterPagesDrawn(before)) {
    if (kept.has(slug)) continue;
    throw new ServiceError(
      "invalid",
      `“${label}” has to stay in the footer, on every page of the site.`,
    );
  }
}

/** One row's fate in a simulated act: changed fields, or `null` for gone. */
type RowChange = Partial<EntryRow> | null;

/** The tree as it would be with these rows changed — for the check above, which
 *  asks what the site would DRAW rather than what a verb intends. */
const rowsWith = (rows: readonly EntryRow[], changes: ReadonlyMap<string, RowChange>): EntryRow[] =>
  rows.flatMap((r) => {
    if (!changes.has(r.id)) return [r];
    const change = changes.get(r.id);
    // An entry that is going away takes its subtree with it, the way the FK's
    // `on delete cascade` does — otherwise a column removal would look, to this
    // check, like a column with its links still in it.
    return change ? [{ ...r, ...change }] : [];
  });

/** Everything a removal takes: the entry and its whole subtree. */
const removalOf = (rows: readonly EntryRow[], id: string): Map<string, RowChange> =>
  new Map([id, ...descendantsOf(rows, id)].map((gone) => [gone, null]));

/**
 * ALL THREE caches, because a single edit can move an item between any two of
 * them: a section dragged out of the menu changes the header AND the rail its
 * pages draw, and "Move to…" carries an entry between the menu and the footer.
 *
 * 🛑 THE FOOTER'S CACHE LIVES IN `site-nav-read.ts` (split for concurrency; see
 * its header), so it is the one to miss: every verb here must clear it, or the
 * site serves the previous footer for up to thirty seconds.
 */
function invalidateNav(): void {
  invalidateNavCache();
  invalidateRailCache();
  invalidateFooterCache();
}

/**
 * Put one level of siblings in a new order.
 *
 * 🛑 THE WHOLE LEVEL, NEVER A PAIR OF POSITIONS, the rule `ReorderableList`
 * hands its callers and `setNav` follows. Two crossing "move up" requests
 * leave two rows sharing a number, and the site then draws whichever the
 * database returns first.
 *
 * The ids have to BE that level, exactly: a level that changed between the
 * load and the drop is a refusal, so somebody else's new entry is never
 * silently dropped to position zero.
 */
export async function reorderNavLevel(
  actor: Actor,
  root: "menu" | "footer",
  parentId: string | null,
  ids: string[],
): Promise<NavTreeEntry[]> {
  assertSection(actor, "website", "write");
  const rows = await entryRows();
  const siblings = rows.filter((r) => r.root === root && r.parentId === parentId);
  const given = new Set(ids);
  if (given.size !== ids.length || siblings.length !== ids.length || siblings.some((s) => !given.has(s.id))) {
    throw new ServiceError("invalid", "That list has changed since you opened it. Reload and try again.");
  }

  await db.transaction(async (tx) => {
    for (const [position, id] of ids.entries()) {
      await tx.update(siteNavEntries).set({ position, updatedAt: new Date() }).where(eq(siteNavEntries.id, id));
    }
  });
  invalidateNav();

  const byId = new Map(rows.map((r) => [r.id, r] as const));
  await recordAudit({
    actor,
    action: "website.navigation_changed",
    subjectLabel: placeLabel(rows, root, parentId),
    detail: { reordered: ids.map((id) => labelOf(byId.get(id)!)) },
  });
  return listNavTree(actor);
}

/**
 * Move an entry to another parent: another section, the menu's own level, a
 * rail, or the footer. The whole of what a drag cannot do.
 *
 * 🛑 THE PAGE'S ADDRESS FOLLOWS IT. A page moved under the Journal lives at
 * `/journal/<its last part>`, the pages under it follow, and every old address
 * forwards with a 302 through the same `site_page_redirects` the editor's own
 * "Change" writes. The rule is `lib/page-address.ts`; the writing is
 * `services/site-addresses.ts`.
 *
 * 🛑 AND THE ENTRY TAKES ITS CHILDREN WITH IT, rather than orphaning them to
 * reposition one.
 */
export async function moveNavEntry(
  actor: Actor,
  id: string,
  to: { root: "menu" | "footer"; parentId: string | null },
): Promise<NavTreeEntry[]> {
  const plan = await planNavMove(actor, id, to);
  if (!plan) return listNavTree(actor);
  const { entry, name, root, parentId, position, subtree, changes, wasIn, nowIn } = plan;

  let dropped: DroppedForward[] = [];
  await db.transaction(async (tx) => {
    dropped = await writeAddresses(tx, changes);
    await tx
      .update(siteNavEntries)
      .set({
        root,
        parentId,
        position,
        updatedAt: new Date(),
      })
      .where(eq(siteNavEntries.id, id));
    // The children follow by their parent_id alone, but a move ACROSS ROOTS has
    // to carry the whole branch: a footer row hanging off a menu row is a row
    // neither reader would find.
    if (root !== entry.root && subtree.length) {
      await tx.update(siteNavEntries).set({ root, updatedAt: new Date() }).where(inArray(siteNavEntries.id, subtree));
    }
  });
  invalidateNav();
  if (changes.length) invalidateLivePathsCache();

  await recordAudit({
    actor,
    action: "website.navigation_changed",
    subjectLabel: name,
    detail: { moved: name, from: wasIn, to: nowIn, ...(subtree.length ? { carried: subtree.length } : {}) },
  });
  await auditAddresses(actor, changes, dropped);
  return listNavTree(actor);
}

/** What `moveNavEntry` would do, every refusal it would meet checked and
 *  nothing written; null when the entry is already there. */
export type NavMovePlan = {
  entry: EntryRow;
  name: string;
  root: "menu" | "footer";
  parentId: string | null;
  /** Its place among its new siblings: after the last. */
  position: number;
  subtree: string[];
  /** The addresses that follow it (lib/page-address.ts), each old one forwarding. */
  changes: AddressChange[];
  wasIn: string;
  nowIn: string;
};

export async function planNavMove(actor: Actor, id: string, to: { root: "menu" | "footer"; parentId: string | null }): Promise<NavMovePlan | null> {
  assertSection(actor, "website", "write");
  const { rows, entry } = await entryOr404(id);
  const name = labelOf(entry) || "That entry";

  const parentId = to.parentId;
  const parent = parentId ? rows.find((r) => r.id === parentId) : null;
  if (parentId && !parent) throw new ServiceError("invalid", "That place has gone. Reload and try again.");
  const root = parent ? parent.root : to.root;
  if (entry.parentId === parentId && entry.root === root) return null;

  // 🛑 A HEADING IS NEVER MOVED. It has no address, so at level 0 it would be a
  // word in the header that goes nowhere and a section `publicSections` cannot
  // draw. The office creates no headings; the ones in a rail arrived by a hub
  // page's deletion (`releasePageFromNav`), so dragging one is a mis-drop.
  if (entry.kind === "heading") {
    throw new ServiceError("invalid", `“${name}” is a heading with no address, so there is nowhere to move it to.`);
  }

  // Into itself, or into something already inside it. The FK would take this
  // quietly — a cycle detaches the whole branch from every root and it simply
  // stops being drawn, with nothing on screen to say where it went.
  if (parentId && new Set([id, ...descendantsOf(rows, id)]).has(parentId)) {
    throw new ServiceError("invalid", `“${name}” can't go inside itself.`);
  }

  // 🛑 THE CAP IS THE DESTINATION ROOT'S, NOT THE MENU'S. `NAV_DEPTH_MAX` is a
  // fact about `SectionSidebar.astro`, which draws links and one level of
  // groups; the footer is one list and draws nothing under its links, so a
  // deeper row there would be stored and never shown.
  const max = navDepthMax(root);
  const depth = (parent ? depthOf(rows, parent) + 1 : 1) + heightOf(rows, id) - 1;
  if (depth > max) {
    throw new ServiceError(
      "invalid",
      root === "footer"
        ? `The footer is one list of pages, so “${name}” can't go there with pages under it. Move those somewhere else first.`
        : `The top menu draws ${max} levels of navigation, and putting “${name}” there would make ${depth}. Move what is under it first.`,
    );
  }

  // "Read the journal", "All issues": a code route below the top level is a
  // link, and the picker does not offer it (`navEntryHolds`).
  if (parent && !navEntryHolds(parent)) {
    throw new ServiceError("invalid", `Nothing can go under “${labelOf(parent)}”.`);
  }

  if (root === "menu" && parentId === null && rows.filter((r) => r.root === "menu" && r.parentId === null).length >= NAV_MAX_ITEMS) {
    throw new ServiceError("invalid", `The menu holds ${NAV_MAX_ITEMS} items. Take one out before adding another.`);
  }
  if (root === "menu" && parentId === null && entry.kind === "page") assertFitsTopMenu(targetOf(entry)?.name ?? name);

  // Once per parent, which the unique indexes also say — caught here so the
  // answer is a sentence rather than a constraint name.
  const siblings = rows.filter((r) => r.root === root && r.parentId === parentId && r.id !== id);
  const clash = siblings.find(
    (s) => (entry.pageId !== null && s.pageId === entry.pageId) || (entry.kind === "route" && s.kind === "route" && s.target === entry.target),
  );
  if (clash) throw new ServiceError("invalid", `“${labelOf(clash) || name}” is already there.`);

  const position = siblings.length ? Math.max(...siblings.map((s) => s.position)) + 1 : 0;
  const subtree = descendantsOf(rows, id);

  // Privacy and Terms may be reordered and may not leave the footer.
  const moved = new Map<string, RowChange>([[id, { root, parentId }]]);
  for (const child of subtree) moved.set(child, { root });
  assertRequiredFooterPagesKept(rows, rowsWith(rows, moved));

  const wasIn = placeLabel(rows, entry.root, entry.parentId);
  const nowIn = placeLabel(rows, root, parentId);

  // 🛑 THE ADDRESS FOLLOWS. The page takes the address of its new place plus its
  // own last part, the pages under it follow it, and each old address forwards.
  // Checked whole before anything is written, so one clash deep in the subtree
  // refuses the move rather than half-making it.
  const changes: AddressChange[] =
    root === "menu" && entry.root === "menu"
      ? planAddresses(
          rows.filter((r) => r.root === "menu").map(addressNode),
          id,
          parentId,
        )
      : [];
  await assertAddressesFree(changes, actor);
  return { entry, name, root, parentId, position, subtree, changes, wasIn, nowIn };
}

/**
 * Put an EXISTING page or code route into the tree, anywhere it can go.
 *
 * Without it a removed footer link or rail entry could not be put back, and an
 * existing page could reach a rail only by passing through the header first.
 *
 * The rules are `moveNavEntry`'s, because the outcome is the same shape (a row
 * under a parent), and two verbs disagreeing about what the tree may hold is
 * how entries the site cannot draw get stored.
 */
export async function addNavEntry(
  actor: Actor,
  to: { root: "menu" | "footer"; parentId: string | null },
  target: { pageId?: string | null; slug?: string | null },
): Promise<NavTreeEntry[]> {
  const { root, parentId, pageId, slug, name, position, changes, nowIn } = await planNavAdd(actor, to, target);
  let dropped: DroppedForward[] = [];
  await db.transaction(async (tx) => {
    dropped = await writeAddresses(tx, changes);
    await tx.insert(siteNavEntries).values({
      root,
      parentId,
      position,
      kind: pageId ? "page" : "route",
      pageId,
      target: slug,
      // Written for a rollback: the previous version names a footer link by
      // `label` alone. This version reads a page entry's page (`navLabel`), and a
      // route keeps these words as its own.
      label: name,
    });
  });
  invalidateNav();
  if (changes.length) invalidateLivePathsCache();
  await auditAddresses(actor, changes, dropped);

  await recordAudit({
    actor,
    action: "website.navigation_changed",
    subjectLabel: name,
    detail: { added: name, to: nowIn },
  });
  return listNavTree(actor);
}

/** What `addNavEntry` would put in, every refusal it would meet checked and
 *  nothing written. */
export type NavAddPlan = {
  root: "menu" | "footer";
  parentId: string | null;
  pageId: string | null;
  slug: string | null;
  name: string;
  /** Its place among its new siblings: after the last. */
  position: number;
  /** The page's address, when this gives a page in no menu its place. */
  changes: AddressChange[];
  nowIn: string;
};

export async function planNavAdd(
  actor: Actor,
  to: { root: "menu" | "footer"; parentId: string | null },
  target: { pageId?: string | null; slug?: string | null },
): Promise<NavAddPlan> {
  assertSection(actor, "website", "write");
  const rows = await entryRows();

  const parentId = to.parentId;
  const parent = parentId ? rows.find((r) => r.id === parentId) : null;
  if (parentId && !parent) throw new ServiceError("invalid", "That place has gone. Reload and try again.");
  const root = parent ? parent.root : to.root;

  // What it points at, resolved before anything is written. A page by id so the
  // entry follows a change of address; a code route by address, checked against
  // the hand-kept list rather than against "is it a real route".
  let pageId: string | null = null;
  let slug: string | null = null;
  /** Where the page lives now, for "Add to menu…" to move it. */
  let pageAddress: string | null = null;
  let name: string;
  if (target.pageId) {
    if (!isUuid(target.pageId)) throw new ServiceError("invalid", "That page no longer exists");
    const [page] = await db
      .select({ id: sitePages.id, slug: sitePages.slug, title: sql<string | null>`${sitePages.published} ->> 'title'`, heading: sql<string | null>`${sitePages.published} ->> 'heading'` })
      .from(sitePages)
      .where(and(eq(sitePages.id, target.pageId), sql`${sitePages.published} is not null`))
      .limit(1);
    if (!page) throw new ServiceError("invalid", "One of those pages isn't on the site any more. Reload and try again.");
    pageId = page.id;
    pageAddress = page.slug;
    name = pageMenuName(page.title, page.heading, page.slug);
  } else {
    slug = normaliseSlug(target.slug ?? "");
    if (!slug) throw new ServiceError("invalid", "Pick a page first");
    if (!NAV_CODED_ROUTES.includes(slug)) throw new ServiceError("invalid", `/${slug} can't be put in the navigation`);
    name = codedRouteName(slug);
  }

  // A parent that is a LINK, not a place: the footer is one list and the rails
  // go three deep, so this is the same cap `moveNavEntry` applies from the
  // other direction.
  const max = navDepthMax(root);
  const depth = parent ? depthOf(rows, parent) + 1 : 1;
  if (depth > max) {
    throw new ServiceError(
      "invalid",
      root === "footer" ? "The footer is one list of pages, so nothing can go under one." : `The top menu draws ${max} levels of navigation, so nothing can go there.`,
    );
  }

  // The same rule as `moveNavEntry`'s: a code route below the top level is a link.
  if (parent && !navEntryHolds(parent)) {
    throw new ServiceError("invalid", `Nothing can go under “${labelOf(parent)}”.`);
  }

  if (root === "menu" && parentId === null && rows.filter((r) => r.root === "menu" && r.parentId === null).length >= NAV_MAX_ITEMS) {
    throw new ServiceError("invalid", `The menu holds ${NAV_MAX_ITEMS} items. Take one out before adding another.`);
  }
  if (root === "menu" && parentId === null && pageId !== null) assertFitsTopMenu(name);

  const siblings = rows.filter((r) => r.root === root && r.parentId === parentId);
  const clash = siblings.find((s) => (pageId !== null && s.pageId === pageId) || (slug !== null && s.kind === "route" && s.target === slug));
  if (clash) throw new ServiceError("invalid", `“${labelOf(clash) || name}” is already there.`);

  // 🛑 "ADD TO MENU…" GIVES A PAGE ITS PLACE, SO IT GIVES IT ITS ADDRESS — but
  // only a page in no menu at all, which is the one that dialog is offered on.
  // A page already somewhere in the menu lives THERE; a second entry for it is
  // a link, and so is anything in the footer.
  const nodes = rows.filter((r) => r.root === "menu").map(addressNode);
  const changes: AddressChange[] =
    pageId !== null && pageAddress !== null && root === "menu" && !nodes.some((n) => n.pageId === pageId)
      ? planAddresses([...nodes, { id: "new", parentId: null, kind: "page", pageId, slug: pageAddress }], "new", parentId)
      : [];
  await assertAddressesFree(changes, actor);
  const position = siblings.length ? Math.max(...siblings.map((s) => s.position)) + 1 : 0;
  return { root, parentId, pageId, slug, name, position, changes, nowIn: placeLabel(rows, root, parentId) };
}

/**
 * Take one entry out of the tree: "Move to… → Other pages", the one way a
 * row leaves a menu. Whether the page is on the site is Publish / Unpublish,
 * which never touches the tree.
 *
 * 🛑 THE PAGE IS UNTOUCHED, and that is the whole difference between this and
 * unpublishing: it keeps its address, its text and its place in the sitemap,
 * and the Pages screen lists it under "Other pages" with the way back
 * beside it.
 *
 * Nothing with entries under it, and never a heading: a heading is a rail
 * group whose hub page was deleted, and what it carries has to go somewhere
 * first.
 */
export async function removeNavEntry(actor: Actor, id: string): Promise<NavTreeEntry[]> {
  const { name, wasIn } = await planNavRemoval(actor, id);
  await db.delete(siteNavEntries).where(eq(siteNavEntries.id, id));
  invalidateNav();
  await recordAudit({ actor, action: "website.navigation_changed", subjectLabel: name, detail: { removed: name, from: wasIn } });
  return listNavTree(actor);
}

/** What `removeNavEntry` would take out, every refusal it would meet checked
 *  and nothing written. */
export async function planNavRemoval(actor: Actor, id: string): Promise<{ name: string; wasIn: string }> {
  assertSection(actor, "website", "write");
  const { rows, entry } = await entryOr404(id);
  const name = labelOf(entry) || "That entry";

  if (descendantsOf(rows, id).length) {
    throw new ServiceError("invalid", `“${name}” has entries under it. Move them somewhere else first.`);
  }
  // A heading has no page behind it, so "out of the menu" would leave nothing
  // anywhere. The rail draws it because a hub page was deleted under it.
  if (entry.kind === "heading") {
    throw new ServiceError("invalid", `“${name}” is a heading, not a page, so there is nothing to take out of the menu.`);
  }
  // Privacy and Terms are footer-only, which is a promise about REACHABILITY.
  assertRequiredFooterPagesKept(rows, rowsWith(rows, removalOf(rows, id)));

  return { name, wasIn: placeLabel(rows, entry.root, entry.parentId) };
}

// ── The guard the rest of the Website section asks ──────────────────────────

/**
 * The whole tree as the subtree walks need it: id, parent, the page each row
 * points at, and (for `navSectionOf`) its root and address.
 *
 * NO ACTOR, like `pageInNav` below: a fact the Website section reads on its own
 * behalf, after its own capability check. Five columns rather than
 * `entryRows`, because the caller wants a shape and not a screen.
 */
export async function navSubtree(): Promise<NavSectionNode[]> {
  return db
    .select({
      id: siteNavEntries.id,
      parentId: siteNavEntries.parentId,
      pageId: siteNavEntries.pageId,
      root: siteNavEntries.root,
      // A route's own address, or the page's. `NavTreeEntry.slug`, the same
      // fact the Pages screen asks `navSectionOf` about.
      slug: sql<string | null>`coalesce(${siteNavEntries.target}, ${sitePages.slug})`,
    })
    .from(siteNavEntries)
    .leftJoin(sitePages, eq(sitePages.id, siteNavEntries.pageId));
}

/**
 * What the TOP MENU calls this page, or null if it is not in the top menu.
 *
 * 🛑 A LABEL, NOT A BOOLEAN: "About is in the top menu" tells somebody where to
 * go and undo it, where "this page is in use" sends them looking. The same
 * shape as the file-in-use refusal in services/site-media.ts.
 *
 * 🛑 LEVEL 0 OF THE `menu` ROOT, NOT THE WHOLE TREE. A rail drops an
 * unpublished page's link quietly (`chromeLinkIsLive`) and `releasePageFromNav`
 * does the same for a delete; the hole a visitor certainly notices is in the
 * HEADER, and that is the one this refuses.
 */
export async function pageInNav(pageId: string): Promise<string | null> {
  if (!isUuid(pageId)) return null;
  const rows = await menuLevelRows();
  const row = rows.find((r) => r.pageId === pageId);
  if (!row) return null;
  return labelOf(row) || "This page";
}

/**
 * EVERY place in the navigation that carries this page (both roots, every
 * level), each named by its trail, for the page editor's warning. A query and
 * not a hand-kept list, because the office can move, add and remove entries.
 *
 * NO ACTOR, like `pageInNav` beside it: both are guards the Website section
 * calls on its own behalf, after its own capability check.
 */
export async function pageNavPlacements(pageId: string): Promise<NavPlacement[]> {
  if (!isUuid(pageId)) return [];
  const rows = await entryRows();
  const nodes = trailNodes(rows);
  const byId = new Map(nodes.map((n) => [n.id, n] as const));
  return (
    rows
      .filter((r) => r.pageId === pageId)
      .map((r) => ({ root: r.root, trail: navTrail(nodes, byId.get(r.id)!) }))
      // Header before footer, then by the trail. `entryRows` orders by position
      // within a parent, which says nothing about entries under DIFFERENT parents,
      // and a sentence naming two places must not reorder itself between loads.
      .sort((a, b) => (a.root === b.root ? a.trail.localeCompare(b.trail) : a.root === "menu" ? -1 : 1))
  );
}

/**
 * Called by site-pages.ts before a delete.
 *
 * 🛑 A DELETE ONLY, NEVER AN UNPUBLISH. A top-menu page unpublishes in one act
 * and leaves the header (`publicNav` does not draw it), and Publish puts it
 * back. A delete would take the entry, and the rail under it, with no Publish
 * to undo it.
 */
export async function assertNotInNav(pageId: string): Promise<void> {
  const label = await pageInNav(pageId);
  if (!label) return;
  throw new ServiceError(
    "invalid",
    // "Move it out": moving is the one control for where a page sits, and it is
    // what the row offers.
    `“${label}” is in the top menu, so this page can't be deleted. Move it out of the menu first (Website → Pages).`,
  );
}

/** A page moving takes its menu item with it — the item points at the ROW —
 *  but the cached menu still holds the old address. */
export { invalidateNavCache };
