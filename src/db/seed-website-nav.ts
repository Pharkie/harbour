import type { Actor } from "../services/authz.js";
import { addNavEntry, listNavTree, moveNavEntry, removeNavEntry, reorderNavLevel } from "../services/site-nav.js";
import { createPage, getPage, publishPage, saveDraft } from "../services/site-pages.js";
import { NAV_CODED_ROUTES, type NavTreeEntry } from "../lib/site-nav.js";
import { navSeed } from "../site/nav-seed.js";

/** A filed news page shows its date in the header, so its first date paragraph
 *  goes from the body. Not anchored to the start: the page's own intro line may
 *  come before it. */
export function stripDateLine(body: string, dateLine: string): string {
  return body.replace(new RegExp(`<p>${dateLine}</p>\\s*`), "");
}

/**
 * How an installation's menu and footer are arranged in the development seed
 * (`src/site/nav-seed.ts`); an installation with none leaves the seeded tree
 * as it is.
 */
export type NavSeed = {
  /** Top-level menu slugs, in order. Anything else the menu holds follows. */
  menu: string[];
  /** Top-level footer slugs, in order. Other footer entries are removed
   *  unless required. */
  footer: string[];
  /** Menu entries taken out of the menu (the footer links to them instead). */
  leaveMenu: string[];
  /** Menu entries moved up to the top level, out of another page's rail. */
  liftToTop: string[];
  /** Pages that also stand at the top level, renamed for the menu: the page is
   *  found in the seeded menu by slug, given the title, and linked from the top
   *  level as well as where it already is. */
  topLevelPages?: { slug: string; title: string }[];
  /** A section filed under a top-level page, with one page moved into it. */
  section: {
    /** The menu page it goes under, by slug. */
    under: string;
    /** Its slug, `<under>/<name>`; its title and heading. */
    slug: string;
    title: string;
    /** The sibling it is placed after, by slug. */
    after: string;
    /** The page filed in it: where from, where to, its date, and
     *  the date line at the top of its body, dropped. */
    filed: { from: string; to: string; date: string; dateLine: string };
  } | null;
};

/**
 * The top menu and the footer, arranged from `navSeed`
 * (src/site/nav-seed.ts).
 *
 * Both are CONTENT, edited in Harbour → Website → Navigation, so this changes
 * the seeded tree the way the office would on that screen, through the same
 * service calls, rather than by a migration that would rewrite a live site's
 * menu.
 *
 * Idempotent: each step looks for what it changes and does nothing once done.
 */
const topLevel = (tree: NavTreeEntry[], root: "menu" | "footer"): NavTreeEntry[] =>
  tree.filter((e) => e.root === root && e.parentId === null).sort((a, b) => a.position - b.position);

/** The level reordered only when its order differs, so a second seed writes no
 *  audit row for a reorder that changes nothing. */
async function reorderIfChanged(actor: Actor, tree: NavTreeEntry[], root: "menu" | "footer", ids: string[]): Promise<NavTreeEntry[]> {
  const now = topLevel(tree, root).map((e) => e.id);
  if (now.length === ids.length && now.every((id, i) => id === ids[i])) return tree;
  return reorderNavLevel(actor, root, null, ids);
}

export async function seedWebsiteNav(actor: Actor): Promise<string> {
  if (!navSeed) return "no arrangement configured";
  const { menu: MENU, footer: FOOTER } = navSeed;
  let tree = await listNavTree(actor);

  // ── The menu ──
  for (const slug of navSeed.leaveMenu) {
    const entry = topLevel(tree, "menu").find((e) => e.slug === slug);
    if (entry) tree = await removeNavEntry(actor, entry.id);
  }
  for (const slug of navSeed.liftToTop) {
    const entry = tree.find((e) => e.root === "menu" && e.slug === slug);
    if (entry && entry.parentId !== null) tree = await moveNavEntry(actor, entry.id, { root: "menu", parentId: null });
  }
  for (const { slug, title } of navSeed.topLevelPages ?? []) {
    const placed = tree.find((e) => e.root === "menu" && e.slug === slug && e.pageId);
    if (!placed?.pageId) continue;
    const page = (await getPage(actor, placed.pageId))!;
    if (page.draft.title !== title || page.published?.title !== title) {
      await saveDraft(actor, page.id, { content: { ...page.draft, title } });
      await publishPage(actor, page.id);
    }
    if (!topLevel(tree, "menu").some((e) => e.pageId === page.id)) {
      tree = await addNavEntry(actor, { root: "menu", parentId: null }, { pageId: page.id });
    }
  }
  const menu = topLevel(tree, "menu");
  const menuOrder = MENU.map((slug) => menu.find((e) => e.slug === slug)?.id).filter((id): id is string => !!id);
  // Anything else the menu holds keeps its place after these.
  const menuRest = menu.filter((e) => !menuOrder.includes(e.id)).map((e) => e.id);
  tree = await reorderIfChanged(actor, tree, "menu", [...menuOrder, ...menuRest]);

  // ── The footer ──
  for (const entry of topLevel(tree, "footer")) {
    if (!FOOTER.includes(entry.slug ?? "") && !entry.required) tree = await removeNavEntry(actor, entry.id);
  }
  // A code route the footer lacks is added; a page it lacks is left out
  // rather than guessed at.
  for (const slug of FOOTER) {
    if (NAV_CODED_ROUTES.includes(slug) && !topLevel(tree, "footer").some((e) => e.slug === slug)) {
      tree = await addNavEntry(actor, { root: "footer", parentId: null }, { slug });
    }
  }
  const footer = topLevel(tree, "footer");
  const footerOrder = FOOTER.map((slug) => footer.find((e) => e.slug === slug)?.id).filter((id): id is string => !!id);
  const footerRest = footer.filter((e) => !footerOrder.includes(e.id)).map((e) => e.id);
  tree = await reorderIfChanged(actor, tree, "footer", [...footerOrder, ...footerRest]);

  return `menu ${topLevel(tree, "menu").map((e) => e.label).join(", ")}; footer ${topLevel(tree, "footer").length} links`;
}

/**
 * `navSeed.section`: a section under a top-level page, with one page filed
 * under it, dated, the way the office arranged it: a page whose body lists
 * its section, placed after a named sibling, and the page moved under it from
 * where it was (its address follows, the old one forwarding), its
 * date set and the date line the import put at the top of its body dropped.
 *
 * The same service calls as the screens, so a migration never rewrites a live
 * site's menu. Idempotent: a second run finds the section and the page there.
 */
export async function seedNewsSection(actor: Actor): Promise<string> {
  const section = navSeed?.section;
  if (!section) return "no section configured";
  let tree = await listNavTree(actor);
  const parent = topLevel(tree, "menu").find((e) => e.slug === section.under);
  if (!parent) return `no ${section.under} section`;

  let news = tree.find((e) => e.root === "menu" && e.slug === section.slug);
  if (!news) {
    const page = await createPage(actor, { slug: section.slug, title: section.title, heading: section.title });
    await saveDraft(actor, page.id, { content: { ...page.draft, body: '<div data-block="section-pages"></div>' } });
    await publishPage(actor, page.id);
    tree = await addNavEntry(actor, { root: "menu", parentId: parent.id }, { pageId: page.id });
    const level = tree.filter((e) => e.parentId === parent.id).sort((a, b) => a.position - b.position);
    const newsEntry = level.find((e) => e.pageId === page.id)!;
    const rest = level.filter((e) => e.id !== newsEntry.id);
    const after = rest.findIndex((e) => e.slug === section.after);
    rest.splice(after + 1, 0, newsEntry);
    tree = await reorderNavLevel(actor, "menu", parent.id, rest.map((e) => e.id));
    news = tree.find((e) => e.id === newsEntry.id)!;
  }

  const { filed } = section;
  const submission = tree.find((e) => e.root === "menu" && e.slug === filed.from);
  if (submission?.pageId) {
    tree = await moveNavEntry(actor, submission.id, { root: "menu", parentId: news.id });
    const page = (await getPage(actor, submission.pageId))!;
    const body = stripDateLine(page.draft.body, filed.dateLine);
    await saveDraft(actor, page.id, { content: { ...page.draft, date: filed.date, body } });
    await publishPage(actor, page.id);
  }
  const isFiled = tree.some((e) => e.parentId === news.id && e.slug === filed.to);
  return isFiled ? `${section.title} under ${parent.label}, its page filed in it` : `${section.title} under ${parent.label}`;
}
