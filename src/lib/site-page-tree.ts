import type { NavTreeEntry } from "./site-nav.js";
import { isCodeRoute } from "./site-routes.js";
import { joinAddress } from "./page-address.js";
import { slugFromName } from "./slug.js";

/**
 * The Pages screen's grouping and indent, taken from the navigation tree.
 *
 * 🛑 THE TREE *IS* THE SHAPE. A prefix table for the grouping and the slug's
 * depth for the indent would both start lying the moment a page moves section
 * without moving address. docs/site-navigation.md, decision 8.
 *
 * Client-safe and pure: the admin island imports it, and it may not reach a
 * service (src/admin/CLAUDE.md).
 */

/** One row, with the depth the tree gives it. Depth 0 is the section's own
 *  page, 1 its children, 2 a group's children. */
export type TreePageRow<T> = { row: T; depth: number };

/** One heading on the Pages screen, and what sits under it, in tree order. */
export type TreePageGroup<T> = { key: string; label: string; rows: TreePageRow<T>[] };

/** The homepage. Not "not in any menu": it is the site's front door, reached by
 *  the lockup on every page, and filing it under an absence would be a category
 *  error rather than a fact. */
export const HOME_GROUP = "Home";

/**
 * 🛑 THE ORPHAN DETECTOR. `harbour-ia.md`'s rule is that the navigation is
 * comprehensive, and this screen proves it: a page here is a real page at a
 * real address that no MENU links to.
 *
 * 🛑 THE FOOTER DOES NOT COUNT. The footer is a list of links on its own
 * screen, Website → Footer, not a second place a page lives, and a Pages screen
 * listing the footer's pages again as a second block of rows would confuse. So
 * Privacy and Terms, which are footer-only, sit here, and the footer links to
 * them.
 */
export const ORPHAN_GROUP = "Other pages";

/**
 * File every row under the top menu's tree, in the tree's own order.
 *
 * 🛑 THE TOP LEVEL MIRRORS THE HEADER. Every top-level entry claims its own
 * page before any nested entry is walked, so a page held both at the top level
 * and under a section (the Circular is "Magazine" in the header and also
 * About → Publications) is filed at the top level, where the header has it. A
 * page then appears once. Otherwise the nested walk takes it first and the
 * top-level heading is left empty and dropped. The footer's entries are not
 * read at all (see `ORPHAN_GROUP`).
 */
export function groupPagesByTree<T extends { slug: string }>(rows: readonly T[], tree: readonly NavTreeEntry[]): TreePageGroup<T>[] {
  const bySlug = new Map<string, T[]>();
  for (const row of rows) {
    const list = bySlug.get(row.slug);
    if (list) list.push(row);
    else bySlug.set(row.slug, [row]);
  }
  const taken = new Set<T>();

  const childrenOf = (parentId: string | null): NavTreeEntry[] =>
    tree.filter((e) => e.root === "menu" && e.parentId === parentId).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));

  /** Pre-order: the entry itself, then its children. What the rail draws, and
   *  what a reader of this screen is picturing. */
  const claim = (entry: NavTreeEntry, depth: number): TreePageRow<T>[] => {
    const here: TreePageRow<T>[] = [];
    for (const row of (entry.slug ? bySlug.get(entry.slug) : undefined) ?? []) {
      if (taken.has(row)) continue;
      taken.add(row);
      here.push({ row, depth });
    }
    return here;
  };
  const walk = (entry: NavTreeEntry, depth: number, own: TreePageRow<T>[] = claim(entry, depth)): TreePageRow<T>[] => {
    const here = [...own];
    for (const child of childrenOf(entry.id)) here.push(...walk(child, depth + 1));
    return here;
  };

  const groups: TreePageGroup<T>[] = [];

  const home = bySlug.get("") ?? [];
  for (const row of home) taken.add(row);
  if (home.length) groups.push({ key: HOME_GROUP, label: HOME_GROUP, rows: home.map((row) => ({ row, depth: 0 })) });

  const sections = childrenOf(null);
  const own = new Map(sections.map((section) => [section, claim(section, 0)]));
  for (const section of sections) {
    const sectionRows = walk(section, 0, own.get(section));
    if (sectionRows.length) groups.push({ key: section.id, label: section.label, rows: sectionRows });
  }

  const orphans = rows.filter((row) => !taken.has(row));
  if (orphans.length) {
    groups.push({
      key: ORPHAN_GROUP,
      label: ORPHAN_GROUP,
      // Alphabetical by address: there is no tree order to follow, and the
      // address is the only thing these rows have in common.
      rows: [...orphans].sort((a, b) => a.slug.localeCompare(b.slug)).map((row) => ({ row, depth: 0 })),
    });
  }
  return groups;
}

/**
 * 🛑 THE SECOND LIST (ruling of 30 Nov): the pages the top menu does not hold, in
 * the order the site shows them. The header left to right (the search icon,
 * then the button beside the account link: Membership for a visitor, Donate
 * for a member), then the footer's own links in its order (Contact, its Links,
 * then Legal), then whatever no menu links to at all.
 */
export const UTILITY_GROUP = "Footer and utility navigation";

/** Where in the site's chrome a row of the second list sits. */
export const UTILITY_PLACES = ["Header", "Header button", "Footer", "Other pages"] as const;
export type UtilityPlace = (typeof UTILITY_PLACES)[number];

/** The header bar's own links, left to right (components/site/TopNav.astro):
 *  the search icon, then the action button's two pages. Code, not data: the
 *  header is not edited. */
export const HEADER_PAGES: readonly string[] = ["search"];
export const HEADER_BUTTON_PAGES: readonly string[] = ["membership", "donate"];
/** The footer's Contact column, drawn by the footer itself (`CONTACT_HREF` in
 *  components/site/Footer.astro), before the footer's own list. */
export const FOOTER_CONTACT_PAGE = "contact";

/**
 * The second list's rows, in runs by where each sits. A row appears once, at
 * its first place (Donate is the header button's and the footer's: header).
 * The footer's list is read as the footer draws it: its links less the
 * required pages, then the required ones (Legal). Runs with no row are left out.
 */
export function utilityRuns<T extends { slug: string }>(rows: readonly T[], tree: readonly NavTreeEntry[]): { place: UtilityPlace; rows: T[] }[] {
  const left = new Map(rows.map((r) => [r.slug, r]));
  const take = (slugs: readonly string[]): T[] =>
    slugs.flatMap((slug) => {
      const row = left.get(slug);
      if (!row) return [];
      left.delete(slug);
      return [row];
    });
  const footer = tree.filter((e) => e.root === "footer" && e.parentId === null && e.slug !== null).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  const footerSlugs = [FOOTER_CONTACT_PAGE, ...footer.filter((e) => !e.required).map((e) => e.slug!), ...footer.filter((e) => e.required).map((e) => e.slug!)];
  const runs: { place: UtilityPlace; rows: T[] }[] = [
    { place: "Header", rows: take(HEADER_PAGES) },
    { place: "Header button", rows: take(HEADER_BUTTON_PAGES) },
    { place: "Footer", rows: take(footerSlugs) },
    { place: "Other pages", rows: [...left.values()].sort((a, b) => a.slug.localeCompare(b.slug)) },
  ];
  return runs.filter((r) => r.rows.length > 0);
}

// ── Where a new page may go ─────────────────────────────────────────────────

/**
 * A place in the tree that can hold a page: the top menu, a section, or a group
 * inside one.
 *
 * `path` is what that place is ADDRESSED at, and the New page dialog uses it to
 * suggest an address — only to suggest one. A page's address and its place in
 * the navigation are two different things (decision 2).
 */
export type NavPlacement = {
  /** "menu" is the top menu itself; anything else is a tree entry's id. */
  id: string;
  /** "About → Governance". Built from the tree, so it reads as the site does. */
  label: string;
  /** The place's own address, where it has one. Null on the top menu and on a
   *  heading. */
  path: string | null;
  depth: number;
};

/** The top menu, as a placement. A literal rather than an empty value so the
 *  dialog's `<select>` has something to hold — an empty option value reads as
 *  "nothing chosen" to a form and to a screen reader alike. */
export const MENU_PLACEMENT = "menu";

/** "Other pages", as a placement: the page is made and filed nowhere, and
 *  is listed under `ORPHAN_GROUP` until somebody links to it. */
export const NO_MENU_PLACEMENT = "none";

/**
 * Every position in the `menu` root a page may be created at, then "Not in
 * any menu" (docs/site-navigation.md, decision 5).
 *
 * 🛑 DEPTH IS CAPPED AT THREE, here and again in the service, because
 * `SectionSidebar.astro` draws links and one level of groups and nothing
 * deeper. A schema that permits ten levels and a component that draws three is
 * a promise the screen cannot keep — so a group's children are not offered.
 */
export function navPlacements(tree: readonly NavTreeEntry[]): NavPlacement[] {
  const childrenOf = (root: "menu" | "footer", parentId: string | null): NavTreeEntry[] =>
    tree.filter((e) => e.root === root && e.parentId === parentId).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));

  // 🛑 THE TOP MENU IS OFFERED AND IS NOT THE DEFAULT — see `defaultPlacement`.
  // Named for the thing ("The top menu") rather than for the table.
  const out: NavPlacement[] = [{ id: MENU_PLACEMENT, label: "The top menu", path: null, depth: 0 }];
  for (const section of childrenOf("menu", null)) {
    const pages = childrenOf("menu", section.id);
    // 🛑 AN EMPTY ENTRY THAT IS OFF THE SITE IS NOT A PLACE: a new page filed
    // there would sit somewhere nobody can reach, and nothing would say so.
    //
    // 🛑 BUT ONE THAT ALREADY HOLDS PAGES IS, WHETHER IT IS UP OR NOT. This
    // dialog is the one way to add a page, so it offers every level that holds
    // pages. A new page is a draft anyway.
    if (!section.slug || (!section.published && !pages.length)) continue;
    // 🛑 A CODE ROUTE THAT IS NOT ALREADY A SECTION IS NOT A PLACE. Filing the
    // first page under Contact, Find a therapist or Events would make it a
    // section (`publicSections`: "a menu item without children is not a
    // section"), growing a whole sidebar onto a page the office cannot open in
    // Harbour to see what it did.
    //
    // 🛑 IT IS NOT "EXCLUDE CODE ROUTES", which would be wrong. `/journal` is a
    // code route that HOLDS editable pages (About the journal, Information for
    // contributors, Editorial board & readers). A code route that is already a
    // section is a real place and stays one; a childless one is a rail that does
    // not exist yet.
    //
    // The same rule the level below follows, and the same escape hatch: "Move
    // to…" offers every entry, so making one of these into a section is still
    // possible and is a deliberate act.
    if (isCodeRoute(section.slug) && !pages.length) continue;
    out.push({ id: section.id, label: section.label, path: section.slug, depth: 1 });
    for (const group of pages) {
      // 🛑 AND A LEAF IS NOT A GROUP: filing a page beneath a page that has never
      // had anything beneath it turns a rail entry into a group by side effect. A
      // place is somewhere that already holds pages, and that rule alone decides
      // it: an unpublished group that holds pages is one, and so is a plain heading
      // (the group a deleted hub page leaves behind), which has no address of its
      // own to suggest.
      if (!childrenOf("menu", group.id).length) continue;
      // 🛑 A HEADING HANDS ON THE SECTION'S ADDRESS, the rule Move to… follows
      // (`placeAddress`), so a page made under a Governance heading is suggested
      // /about/safeguarding, not a top-level /safeguarding.
      out.push({ id: group.id, label: `${section.label} → ${group.label}`, path: group.slug ?? section.slug, depth: 2 });
    }
  }
  // 🛑 NOT THE FOOTER. The footer is a list of LINKS kept on its own screen,
  // Website → Footer, where "Add link…" offers every published page wherever it
  // sits.
  //
  // 🛑 BUT "NOT IN ANY MENU" IS, last, as the Pages screen draws it. A page meant
  // for the footer alone is New page, then Add link…, and it lands where the
  // screen lists every such page, so it is not lost.
  out.push({ id: NO_MENU_PLACEMENT, label: ORPHAN_GROUP, path: null, depth: 0 });
  return out;
}

/**
 * Where the New page dialog starts.
 *
 * 🛑 THE FIRST SECTION, NEVER THE TOP MENU. The top menu is six items of
 * chrome carried on every page by every visitor, and a dialog that starts there
 * would make "add a page" mean "add a word to the header" for anybody who did
 * not read the picker. The first section is About on the site as it stands.
 */
export const defaultPlacement = (places: readonly NavPlacement[]): string =>
  places.find((p) => p.depth === 1)?.id ?? MENU_PLACEMENT;

// ── The address a new page is offered ───────────────────────────────────────

/**
 * A page's address, suggested from where it is going and what it is called.
 * Only a suggestion — the field stays editable, because a page's address and
 * its place in the navigation are two different things (decision 2).
 *
 * 🛑 NEVER AN ADDRESS THE FORM WOULD REFUSE. `/events/*` and
 * `/find-a-therapist/*` belong to the code, so under either the suggestion
 * drops to the top level, which is an address that works; a page may live one
 * part below the Journal. The rule is `joinAddress` (lib/page-address.ts),
 * which Move to… follows too.
 *
 * 🛑 AND AN APOSTROPHE JOINS A WORD RATHER THAN SPLITTING IT: "Reviewer's
 * guidelines" is `reviewers-guidelines`. That rule lives in `slugFromName`
 * (`lib/slug.ts`), shared with the tier form.
 *
 * In `lib/` rather than in the dialog so it can be tested: the claim is about
 * every place the tree offers, and a function declared inside a component can
 * only be exercised through the screen.
 */
export function suggestAddress(parentPath: string | null, heading: string): string {
  const leaf = slugFromName(heading);
  return leaf ? joinAddress(parentPath ?? "", leaf) : "";
}

/** The small screen of a page that is edited elsewhere (Website → Pages, the
 *  row's name): Open on the site, where it sits, Unpublish. */
export const pageScreenPath = (slug: string): string => `/website/page/${slug}`;
