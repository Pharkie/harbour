import type { Locator, Page } from "@playwright/test";

// 🛑 A STACKED ADMIN LIST DRAWS EVERY ROW TWICE, and this is the one place that
// knows it.
//
// Design §91: below `lg` an admin table becomes a list of cards rather than
// scrolling sideways. Both layouts live in the DOM — one is hidden by
// breakpoint, not unmounted — so a locator that matches "the row's link" matches
// two elements per row, and SOURCE ORDER PUTS THE HIDDEN CARD FIRST. A bare
// `.first().click()` then waits for a `display: none` element until it times
// out, and reads exactly like the list failing to load.
//
// That cost five specs in one afternoon when Events stacked, each of them
// carrying its own hand-typed copy of the same selector. More lists are due to
// stack (docs/backlog.md, "Admin tables on phones"), so the selector lives here
// once and the `visible=true` filter cannot be forgotten by the sixth caller.

// The furniture every section has: a settings cog, a category editor, a "new"
// button. None of them is a row, and all of them live inside `main` at phone
// width because that is where the rail folds to.
const COMMON = [`[href$="/categories"]`, `[href$="/settings"]`, `[href$="/new"]`];

// 🛑 AND THE FURNITURE EACH SECTION HAS OF ITS OWN, which is the half a shared
// helper gets wrong quietly. Every entry here is a link that starts
// `/admin/<section>/` and is NOT a row, so without it the helper returns a
// count that is right for the wrong reason — or clicks a settings page and
// reports it as a record.
const EXTRA: Record<string, string[]> = {
  // Drafts link to `/emails/<id>/edit`, and they are a second list on the same
  // screen. The sent-campaigns list is what `adminRows` means here.
  emails: [`[href$="/edit"]`, `[href$="/templates"]`],
  // The Journal screen is two lists in one component: articles at
  // `/journal/<id>`, issues at `/journal/issues/<id>`. Both tabs stack, so the
  // exclusion is not about which one has cards — it is that
  // `adminRows(page, "journal")` means ARTICLE rows, and an issue is a
  // different list on the same screen. `add-issue` and the readership link are
  // section tools.
  //
  // 🛑 `/journal/authors` IS A SECTION TOOL IN THE RAIL. The rail folds into
  // `main` at phone width, so the Authors button is a VISIBLE link starting
  // `/admin/journal/`, and `.first()` would pick it ahead of every article.
  // `/authors/` excludes the register's own rows too, so a journal-scoped
  // locator run on that screen returns nothing rather than the wrong
  // something — the rule this map exists for.
  journal: [`[href*="/issues/"]`, `[href$="/stats"]`, `[href$="/add-issue"]`, `[href$="/authors"]`, `[href*="/authors/"]`],
  // A renewal card's href is `/admin/people/<id>/renewals/<year>` — a People
  // href that is not a People row. Excluded so a People-scoped locator run on
  // the renewals screen returns nothing rather than the wrong something.
  people: [`[href*="/renewals/"]`],
};

/**
 * The rows of an admin list section — the links that open a record, with the
 * section's own furniture (settings, categories, "new", and whatever else that
 * section hangs off its own URL prefix) excluded.
 *
 * 🛑 TWO OF THE SEVEN STACKED LISTS CANNOT USE THIS, and reaching for it
 * anyway is how you get a green test measuring nothing:
 *
 *  · **People** — the TABLE row is a `div`, not an anchor (its name is the
 *    link), so above `lg` this returns 0. Below `lg` it returns the cards. Use
 *    `[data-row]`, or `[data-row] a` for the row's link.
 *  · **UKCP renewals** — the row's destination is under `/admin/people/`, so
 *    `adminRows(page, "renewals")` matches nothing at any width. Use
 *    `[data-row]`, or the `/renewals/` href directly.
 *
 * `[data-row]` remains single and table-only by design (see StackedCard.tsx:
 * the card deliberately refuses the attribute, even now that it can carry a
 * selection checkbox), so it is the selector that works unchanged at desktop
 * width for every list.
 *
 * @param section the URL segment, e.g. "events", "emails", "journal".
 */
export function adminRows(page: Page, section: string): Locator {
  const not = [...COMMON, ...(EXTRA[section] ?? [])].map((s) => `:not(${s})`).join("");
  return page.locator(`a[href^="/admin/${section}/"]${not}`).locator("visible=true");
}
