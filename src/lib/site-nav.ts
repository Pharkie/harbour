import { nameFromSlug } from "./site-routes.js";
import { APP_SECTIONS_INFO, type AppSectionKey } from "./site-sections.js";
import { ORG_SHORT_NAME } from "./org.js";

/**
 * The rules and shapes of the site's navigation: the top menu, the section
 * rails and the footer.
 *
 * 🛑 THE FOOTER IS EDITABLE, and a second root of the same tree: which pages
 * go in it is a human choice, not derived from the top level, which would
 * only repeat the primary navigation.
 *
 * 🛑 AND IT IS ONE LIST, NOT COLUMNS: how pages are presented on a phone,
 * tablet or desktop is a technical concern, not the editor's. What the office
 * arranges is which pages the footer carries and in what order.
 * docs/site-navigation.md, decision 3.
 *
 * The navigation itself is rows of `site_nav_entries`, seeded by the
 * migrations. When that table cannot be read the site serves no navigation
 * rather than a copy kept in code.
 *
 * Everything in this file is CLIENT-SAFE — the admin bundle imports it, so it
 * may not reach a service or Drizzle (src/admin/CLAUDE.md).
 */

/**
 * 🛑 SIX IS A LAYOUT GUARANTEE, NOT A SUGGESTION.
 *
 * The designed header is one row: the logo, the menu, a divider, and either
 * the account circle and one action or Sign in + Join the Society. It fits six
 * items beside the logo at every step of TopNav.astro's collapse, down to the
 * width where the burger takes over. A seventh would push the cluster off the
 * end, and the person who added it would not see that until they looked at the
 * site on a laptop.
 *
 * So the cap is enforced in the service, not just disabled in the UI. Design
 * owns this row (docs/design-source/); if the drawing changes, this number
 * changes with it.
 */
export const NAV_MAX_ITEMS = 6;

/**
 * A menu label is a word or two. The cap is the same layout guarantee as the
 * item count from the other direction: six items of thirty characters is the
 * same broken row as seven items. "Find a therapist" is 16.
 */
export const NAV_LABEL_MAX = 24;

/**
 * 🛑 THREE LEVELS, AND THE THIRD IS A GROUP. `About → Governance →
 * Constitution`, and nothing deeper.
 *
 * The cap is here rather than in the schema because it is a fact about the
 * COMPONENT: `SectionSidebar.astro` draws links and one level of groups, and
 * the footer draws one list of links. A schema that permitted ten levels and a
 * rail that drew three would be a promise the screen cannot keep — the fourth
 * level would be stored, invisible, and impossible to find again.
 *
 * Enforced in `moveNavEntry`, which is the only way an entry changes depth.
 */
export const NAV_DEPTH_MAX = 3;

/**
 * 🛑 AND THE FOOTER DRAWS ONE, WHICH IS A DIFFERENT COMPONENT'S FACT.
 *
 * `NAV_DEPTH_MAX` is the rail's: `SectionSidebar.astro` draws links and one
 * level of groups. The footer is ONE LIST of pages, so anything under a footer
 * link would be stored, invisible, and impossible to find again.
 */
export const navDepthMax = (root: "menu" | "footer"): number => (root === "menu" ? NAV_DEPTH_MAX : 1);

/**
 * The pages the footer has to carry on every page of the site.
 *
 * 🛑 Privacy and Terms are FOOTER-ONLY. Both halves are load-bearing — they
 * are not in the menu or any rail by choice, and they are in the footer
 * because a visitor must be able to reach them from anywhere. So the office
 * may reorder them and reword them, and may not move them out of the footer or
 * delete them while they are the only footer placement left.
 *
 * A SLUG LIST rather than a column on the table: the rule is about two specific
 * pages of the Society's website, not a property an editor can grant or revoke —
 * and a flag somebody could clear would be the refusal with a switch beside it.
 *
 * Enforced in `services/site-nav.ts` (move, remove), against what the tree
 * DRAWS rather than against a row: the acts that break this are all "the last
 * visible placement went".
 */
export const FOOTER_REQUIRED_PAGES: readonly string[] = ["privacy", "terms"];

/** True for a page the footer has to keep. Takes an address with or without its
 *  leading slash, because callers hold both. */
export const isRequiredFooterPage = (slug: string | null | undefined): boolean =>
  !!slug && FOOTER_REQUIRED_PAGES.includes(slug.replace(/^\/+|\/+$/g, "").toLowerCase());

/** One link in a section rail. `external` marks a link OUT of the section, so
 *  the section does not claim the path. */
export type RailLink = { label: string; href: string; external?: boolean };
/**
 * A group of rail links under a heading.
 *
 * 🛑 `href` IS OPTIONAL BECAUSE A GROUP OUTLIVES ITS HUB. The heading is
 * normally a page of its own (About → Governance is `/about/governance`), and
 * carries no address when that page has been HIDDEN — `visibleNav` in
 * `SiteLayout.astro` drops the link and keeps the group — or DELETED, which
 * `releasePageFromNav` turns into the same shape. Either way the Constitution
 * and the policies stay reachable under a plain heading rather than being
 * orphaned to punish one page. `SectionSidebar.astro` draws the headingless
 * case as muted text; `publicSections` builds it.
 */
export type RailGroup = { label: string; href?: string; items: RailLink[] };
/** A rail entry: a link, or a group of them under a heading. */
export type RailEntry = RailLink | RailGroup;

/**
 * What a section's RAIL is called: the name on its disclosure on a phone, and
 * the accessible name of the `<nav>` it draws (`SectionSidebar.astro`).
 * `icon`: the section's pages open with the brand icon above their heading,
 * as the designer's About page does (`PageHead.astro`).
 *
 * 🛑 NOT THE MENU LABEL, AND NOT IN THE TREE. The header says "About" and
 * "Journal"; the rail beside the page says "About the <short name>" and "The journal",
 * because the name over a column of links is doing a different job from a word
 * in a row of five. Deriving one from the other would silently rewrite both.
 *
 * It is chrome COPY, which design owns, in the same way `NAV_MAX_ITEMS` is a
 * layout guarantee rather than a preference. A section with no entry here falls
 * back to its menu label, so a third section gaining a rail — which the tree
 * makes possible without a developer — gets a sensible name rather than none.
 */
export const SECTION_CHROME: Readonly<Record<string, { label: string; ariaLabel: string; icon?: boolean }>> = {
  "/about": { label: `About the ${ORG_SHORT_NAME}`, ariaLabel: "About the Society", icon: true },
  "/journal": { label: "The journal", ariaLabel: "The journal" },
};

/**
 * Code routes that may be put in the navigation.
 *
 * 🛑 DELIBERATELY NOT `DEVELOPER_PAGES`. That list is every code route a reader
 * would recognise as a page, which is the right answer for the "can I edit
 * this?" screen and the wrong one here: it includes `/welcome` and
 * `/welcome/step`, the onboarding wizard, which is reached from an emailed link
 * and would be nonsense in the Society's main menu.
 *
 * So this is a hand-kept list of the code routes that are somewhere a visitor
 * might be SENT, and `tests/unit/site-nav.test.ts` fails if one of them stops
 * being a real route. Adding one is a deliberate act, which is the point.
 *
 * 🛑 IT IS "ANYWHERE IN THE NAVIGATION", NOT "IN THE MENU". The rails and the
 * footer are entries in the same tree, and the Journal rail links
 * `/journal/issues`, so a list scoped to the top menu would reject a route the
 * navigation carries. Website → Navigation's picker therefore offers "Journal
 * issues", a destination the Society may legitimately want in the menu.
 */
export const NAV_CODED_ROUTES: readonly string[] = [
  "committee",
  "contact",
  "events",
  "find-a-therapist",
  "join",
  "journal",
  "journal/issues",
  "membership",
];

/** One menu item as the public site renders it. */
export type PublicNavItem = { href: string; label: string };

/**
 * One menu item as the ADMIN sees it: what it points at, what the target is
 * called, and the label overriding that name if there is one.
 *
 * `pageId` and `slug` are exclusive — a menu item points either at an editable
 * page (by id, so it follows the page when the address changes) or at a code
 * route (by address, because there is no row to point at).
 */
export type NavItemView = {
  id: string;
  pageId: string | null;
  slug: string;
  /** What the target is called when nobody overrides it: the page's heading, or
   *  the code route's public name. */
  name: string;
  /** The short label the menu shows instead of `name`. Null = show `name`. */
  label: string | null;
  /** False only for an editable page that has come off the site: its entry
   *  keeps its place and the header stops drawing it (`unpublishPage`). */
  published: boolean;
};

/** Something the menu can be pointed at, for the picker. */
export type NavTarget = { pageId: string | null; slug: string; name: string };

/**
 * One entry of the whole tree, as Website → Navigation shows it.
 *
 * Here rather than in the service because the admin island imports it and
 * cannot reach `src/services/**` (src/admin/CLAUDE.md) — the same reason
 * `NavItemView` is here.
 *
 * FLAT, in tree order, for the screen to nest. `ReorderableList` takes one list
 * per parent and hands back the whole of that list, which is also what a save
 * writes, so a nested payload would be unpicked on arrival and rebuilt on the
 * way out.
 */
export type NavTreeEntry = {
  id: string;
  root: "menu" | "footer";
  parentId: string | null;
  position: number;
  kind: "page" | "route" | "heading";
  pageId: string | null;
  /** The address, without a leading slash. Null on a heading, which has none. */
  slug: string | null;
  /** What the navigation shows here: a page's own name, or a route's or a
   *  heading's own words (`navLabel`). */
  label: string;
  /**
   * The footer has to carry this page on every page of the site — Privacy and
   * Terms.
   *
   * 🛑 THE SCREEN DRAWS NO REMOVE ON THESE ROWS, which is why the
   * flag travels with the entry rather than being recomputed from the slug in
   * the component: a control the service will refuse is a control that wastes
   * the click, and the rule is the service's.
   */
  required: boolean;
  /** False only for an editable page that has come off the site. The entry
   *  stays and its link goes quiet — the state /about/history is in. */
  published: boolean;
};

/** What a root is called on screen, in one place so that every screen spells
 *  it the same way. */
export const navRootLabel = (root: "menu" | "footer"): string => (root === "menu" ? "Top menu" : "Footer");

/** The least an entry has to be for its trail to be written. `NavTreeEntry` and
 *  the service's own row shape both satisfy it. */
export type NavTrailNode = { id: string; parentId: string | null; root: "menu" | "footer"; label: string };

/**
 * "Top menu → About → Governance" — where an entry sits, root first.
 *
 * 🛑 THE ONE NAMING, used by the Move to… picker and by the page editor's
 * "this is in the site's navigation" warning. A place in a tree of thirty is
 * the place somebody means rather than a word that appears three times, and two
 * screens spelling the same place differently is worse than either spelling.
 *
 * The `seen` set is not decoration: the service refuses a cycle, but this runs
 * on a read and a loop here would hang the request rather than return a wrong
 * answer.
 */
export function navTrail(entries: readonly NavTrailNode[], entry: NavTrailNode): string {
  const parts = [entry.label];
  const seen = new Set([entry.id]);
  let cursor = entry.parentId ? entries.find((e) => e.id === entry.parentId) : undefined;
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    parts.unshift(cursor.label);
    cursor = cursor.parentId ? entries.find((e) => e.id === cursor!.parentId) : undefined;
  }
  return [navRootLabel(entry.root), ...parts].join(" → ");
}

/** The least an entry has to be for the subtree walk below. The service's own
 *  row shape and `NavTreeEntry` both satisfy it. */
export type NavSubtreeNode = { id: string; parentId: string | null; pageId: string | null };

/**
 * Every page that sits UNDER this one in the navigation, at any depth.
 *
 * 🛑 THE RULE BEHIND "a section page going off the site takes its pages with
 * it", AND IT LIVES HERE BECAUSE THREE CALLERS ASK IT. The service asks it to
 * perform the act, the page editor asks it to name the pages in its
 * confirmation, and the Pages screen asks it to name them in the row's. Two
 * implementations of "which pages go with it" is a dialog that lists one set
 * and an act that takes another.
 *
 * 🛑 BY PAGE, NOT BY ENTRY. A page can sit in the tree more than once — /journal
 * is a section, a rail link and a cross-link from Publications — and the act is
 * performed on the PAGE, so every entry pointing at it contributes its children.
 * Asking per entry would make the answer depend on which of three identical rows
 * somebody happened to press.
 *
 * The page itself is never in the answer, and neither is a page that appears
 * twice.
 */
export function pageIdsUnderPage(entries: readonly NavSubtreeNode[], pageId: string): string[] {
  return pageIdsBelow(
    entries,
    entries.filter((e) => e.pageId === pageId),
    pageId,
  );
}

/** The page ids at any depth below these entries, once each, less `except`. */
function pageIdsBelow(entries: readonly NavSubtreeNode[], from: readonly NavSubtreeNode[], except: string | null): string[] {
  const under = new Set<string>();
  const walk = (parentId: string) => {
    for (const child of entries.filter((e) => e.parentId === parentId)) {
      if (child.pageId && child.pageId !== except) under.add(child.pageId);
      // The tree has no cycles (the service refuses one), and the ids are
      // unique, so this terminates on the row count.
      walk(child.id);
    }
  };
  for (const entry of from) walk(entry.id);
  return [...under];
}

/** An entry as the section walk needs it: the subtree node, plus which root and
 *  what address. `NavTreeEntry` satisfies it, and so does the service's row. */
export type NavSectionNode = NavSubtreeNode & { root: "menu" | "footer"; slug: string | null };

/**
 * Which of the three code sections (Find a therapist, Events, Journal) this row
 * IS, or null.
 *
 * 🛑 A TOP-MENU ROW ONLY. "All issues" is at a /journal address too, and an
 * Unpublish on it that took the whole Journal off would be a surprise. The
 * section's own row is the one place it goes off and comes back.
 *
 * 🛑 AND ONLY THE CODE ROUTE AT THE SECTION'S OWN ADDRESS. Addresses follow
 * the menu, so the Journal's own pages live at `/journal/…`: a page such as
 * "Information for contributors" added to the top menu, or "Journal issues"
 * (`/journal/issues`) at the top level, must not wear the Journal's status or
 * an Unpublish that takes the whole Journal off.
 */
export const navSectionOf = (entry: Pick<NavSectionNode, "root" | "parentId" | "slug" | "pageId">): AppSectionKey | null => {
  if (entry.root !== "menu" || entry.parentId !== null || entry.pageId || !entry.slug) return null;
  return APP_SECTIONS_INFO.find((s) => s.path === `/${entry.slug}`)?.key ?? null;
};

/**
 * Whether anything can be filed under this entry.
 *
 * 🛑 A CODE ROUTE BELOW THE TOP LEVEL IS A LINK, NOT A PLACE (PR #714). "Read
 * the journal" and "All issues" are the Journal rail's links to pages the code
 * draws, and a page filed under either would land somewhere nobody means: the
 * top level, or `/journal/…`. The same holds for Committee under Governance
 * and the Journal's cross-link under Publications.
 *
 * AT THE TOP LEVEL A CODE ROUTE IS A SECTION, OR BECOMES ONE: a top-level entry
 * with children has a rail (docs/site-navigation.md), which is how the Journal
 * holds its three pages. So Journal, Events, Find a therapist and Contact stay
 * places, and filing a page under a childless one is Move to…'s deliberate act
 * (`navPlacements` leaves it out of New page for that reason).
 *
 * One predicate for the picker and the service, because a picker is not a guard.
 */
export const navEntryHolds = (entry: { kind: "page" | "route" | "heading"; parentId: string | null }): boolean =>
  entry.kind !== "route" || entry.parentId === null;

/**
 * Every page FILED UNDER a code section in the menu, at any depth, whatever its
 * address.
 *
 * 🛑 THE RULE BEHIND "if they live under journal, they unpublish with
 * journal". Unpublishing a section takes its addresses off the site, and the
 * pages filed under it go too, whatever their own address. Where a page is
 * FILED is what decides it, as it is for a page section (`pageIdsUnderPage`),
 * and for the same reason it lives here: the service performs the act from it
 * and the Pages screen names the pages from it, so the two cannot disagree.
 */
export function pageIdsUnderSection(entries: readonly NavSectionNode[], key: AppSectionKey): string[] {
  return pageIdsBelow(
    entries,
    entries.filter((e) => navSectionOf(e) === key),
    null,
  );
}

/**
 * One place in the site's navigation that carries a page.
 *
 * The tree is the answer to "where is this page linked from", and it is a
 * QUERY: a hand-kept list of the chrome's addresses would drift from the tree
 * on the first drag in Website → Navigation, and nothing would fail when it
 * did.
 */
export type NavPlacement = {
  root: "menu" | "footer";
  /** Where the entry sits, e.g. "Top menu → About → Governance". */
  trail: string;
};

/**
 * What the navigation calls an entry.
 *
 * 🛑 A PAGE IS CALLED WHAT THE PAGE IS CALLED. A page entry's stored `label`
 * is read only when the page has no name, so one page cannot wear two names in
 * two places. Renaming a page happens in its editor, and every place that
 * links to it follows.
 *
 * A code route and a heading KEEP their own words, because neither has an
 * editor to rename it in. A heading is nothing but its words (the group a
 * deleted hub page leaves behind), and a route's code name is not a menu word:
 * `/contact` is "Contact the Society" on the Pages screen and "Contact" in the
 * menu.
 */
export const navLabel = (item: { kind: "page" | "route" | "heading"; label: string | null; name: string }): string =>
  item.kind === "page" ? item.name || (item.label?.trim() ?? "") : item.label?.trim() || item.name;

/** The top menu's word for a code route whose public name is longer. */
const ROUTE_MENU_WORDS: Readonly<Record<string, string>> = { contact: "Contact" };

/**
 * What the navigation calls a code route that has no words of its own: the
 * top menu's word for it where that differs from its public name, and
 * otherwise its public name.
 *
 * 🛑 THE MENU'S WORD FIRST, because a route has no editor and nothing can
 * retype it. So a route that leaves a menu and comes back comes back as design
 * named it.
 */
export const codedRouteName = (slug: string): string => ROUTE_MENU_WORDS[slug] ?? nameFromSlug(slug);

/**
 * 🛑 WHAT TO CALL A PAGE IN A MENU, which is not always its heading.
 *
 * A page carries two names — the browser-tab `title` and the `heading` its h1
 * shows — and neither is reliably the short one. `/about`'s heading is "A
 * community built around the existential approach.", a designed opening line
 * that is nobody's idea of a menu item; the newsletter archive's title is
 * "<newsletter> · " and the organisation's full name, carrying a site
 * suffix the import baked in.
 *
 * So: the SHORTER of the two, preferring the title on a tie. Not arbitrary —
 * short is the actual criterion for a word in a menu row, and both candidates
 * are names the page already answers to, so neither invents anything.
 *
 * Falls back to the address when a page has neither, which only a page created
 * outside the editor can manage.
 */
export function pageMenuName(title: string | null | undefined, heading: string | null | undefined, slug: string): string {
  const candidates = [title?.trim(), heading?.trim()].filter((s): s is string => !!s);
  if (!candidates.length) return nameFromSlug(slug);
  return candidates.reduce((best, c) => (c.length < best.length ? c : best));
}

/**
 * 🛑 A PAGE IS IN WEBSITE → PAGES ONCE. The menu links one address from several
 * places (About is its own first rail item; Publications links the journal's
 * front page; the Journal's rail has "Read the journal"), and each is an entry
 * of the tree, so the list would show /journal three times. The entries not
 * drawn again, which stay in the navigation:
 *
 * - a LEAF whose address a section (an entry with a rail under it) also has:
 *   the section keeps the row, because its rail lives inside that row. Taking
 *   the first-seen /journal (Publications' link) instead once dropped the whole
 *   Journal rail, the journal's own pages with it.
 * - a leaf whose address an earlier row already has, in the order the list reads.
 *
 * 🛑 THE TOP LEVEL IS READ FIRST, in the header's order, so that it mirrors the
 * header: a top-level entry is never a repeat of something nested (the Circular
 * is "Magazine" in the header and also under About → Publications; the nested
 * link is the one not drawn again). Only a second top-level entry with the same
 * address is a repeat.
 *
 * A section is always drawn, so no rail is ever lost.
 */
export function repeatedNavEntries(tree: readonly NavTreeEntry[]): Set<string> {
  const menu = tree.filter((e) => e.root === "menu");
  const hasRail = new Set(menu.map((e) => e.parentId).filter((id): id is string => id !== null));
  const sections = new Set(menu.filter((e) => e.slug !== null && hasRail.has(e.id)).map((e) => e.slug));
  const seen = new Set<string>();
  const repeats = new Set<string>();
  const topLevel = menu.filter((m) => m.parentId === null).sort((a, b) => a.position - b.position);
  const topKept = new Set<string>();
  for (const e of topLevel) {
    if (e.slug === null) topKept.add(e.id);
    else if (!seen.has(e.slug)) {
      seen.add(e.slug);
      topKept.add(e.id);
    } else if (hasRail.has(e.id)) topKept.add(e.id);
  }
  const walk = (parentId: string | null) => {
    for (const e of menu.filter((m) => m.parentId === parentId).sort((a, b) => a.position - b.position)) {
      const leaf = !hasRail.has(e.id);
      if (parentId === null ? !topKept.has(e.id) : leaf && e.slug !== null && (seen.has(e.slug) || sections.has(e.slug))) {
        repeats.add(e.id);
        continue;
      }
      if (parentId !== null && e.slug !== null) seen.add(e.slug);
      walk(e.id);
    }
  };
  walk(null);
  return repeats;
}
