import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { lockPageScroll } from "../lib/scroll-lock";
import { facetGroupRenders, facetOptionMatches, facetSearch, facetView, liveFacetOptions, type FacetGroupVisibility } from "../lib/facets";

// Shared scaffold for every admin list view, so they're learnable once (see the
// "Table standard" in specification.md). Every list is a left **filter sidebar**
// (faceted, with live counts) + the list/table on the right. Members adds saved
// views above its facets; otherwise the structure is identical everywhere.
//
// Filtering is in-memory over the already-fetched rows (the lists are small and
// already client-fetched), mirroring the Members pattern.

/** What a list tells its filter sheet, so the sheet can name its own foot. */
export type SheetCounts = {
  /** Facets on, for "Filters · N" and "Clear N". Search text is not one. */
  active?: number;
  /** Rows on screen under the current filters, for "Show N people". Left out
   *  where the list cannot give a count cheaply (the foot then reads "Done"). */
  count?: number;
  /** Singular and plural of what the rows are. */
  noun?: [one: string, many: string];
  /** Where "Clear N" goes. */
  onClear?: () => void;
};

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/** Below lg the filters are ONE bottom sheet: focus moves in, Tab stays in,
 *  Escape closes, and focus goes back to the trigger however it closed. */
function useFilterSheet(open: boolean, close: () => void, surfaceRef: React.RefObject<HTMLElement | null>, triggerRef: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const surface = surfaceRef.current;
    surface?.querySelector<HTMLElement>("[data-sheet-close]")?.focus({ preventScroll: true });
    const unlock = lockPageScroll();
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        return;
      }
      if (e.key !== "Tab" || !surface) return;
      const items = [...surface.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !surface.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    // Growing to a desktop width turns the sheet back into the rail.
    const rail = window.matchMedia("(min-width: 1024px)");
    const onRail = () => rail.matches && close();
    document.addEventListener("keydown", onKey, true);
    rail.addEventListener("change", onRail);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      rail.removeEventListener("change", onRail);
      unlock();
      if (trigger?.isConnected) trigger.focus();
    };
  }, [open, close, surfaceRef, triggerRef]);
}

export function ListLayout({
  sidebar,
  tools,
  toolsFromLg = false,
  toolsFold = false,
  sheet,
  children,
}: {
  /** The FACETS. Pass null when this view has none — see the note below. */
  sidebar?: ReactNode;
  /** Section tools (the settings cog, a report link). Always visible in the
   *  rail, never inside the filter sheet: they are not filters, and a
   *  section's own settings live at the top of its sidebar so they stay reachable
   *  when a facet list is long (docs/harbour-ia.md). */
  tools?: ReactNode;
  /** Draw a tools-only rail from lg up, and nothing below it: People's
   *  sub-pages, whose list folds the same buttons behind Filters on a phone. */
  toolsFromLg?: boolean;
  /** Below lg, fold a long set of tools behind a "Tools" disclosure rather than
   *  stacking them above the list. People's six. */
  toolsFold?: boolean;
  /** What the sheet's trigger and foot say. */
  sheet?: SheetCounts;
  children: ReactNode;
}) {
  // Filters are ONE bottom sheet below lg (the same on every list, admin and
  // public) and the always-on left rail at lg. The sidebar is rendered once and
  // restyled by CSS — see docs/facets.md.
  //
  // 🛑 THE TOGGLE ONLY EXISTS WHEN THERE ARE FILTERS. A view with no facets
  // (the Journal's Issues tab, say) would otherwise get a full-width band above
  // the content on a phone with a "Filters" control that opens nothing. A
  // control that opens an empty sheet is worse than no control: it reads as a
  // broken screen, and on a 390px board it costs a sixth of the viewport before
  // the list starts.
  const [open, setOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useFilterSheet(open, close, surfaceRef, triggerRef);
  const hasFilters = sidebar !== null && sidebar !== undefined && sidebar !== false;
  const hasTools = tools !== null && tools !== undefined && tools !== false;
  const hasRail = hasFilters || hasTools;
  if (!hasRail) return <div className="flex min-w-0 flex-1 flex-col">{children}</div>;
  const active = sheet?.active ?? 0;
  const noun = sheet?.noun;
  const showLabel = sheet?.count == null ? "Done" : `Show ${sheet.count}${noun ? ` ${sheet.count === 1 ? noun[0] : noun[1]}` : ""}`;
  return (
    // 🛑 `content-start` BELOW lg, the other half of the empty band. Rendering
    // nothing in the rail is not enough: `flex-1` makes this grid fill its flex
    // parent, and at one column that is TWO auto rows sharing the leftover height
    // between them, so a rail whose children measure 13px would paint a 175px band
    // of recessed wash above the list: empty SPACE, not empty content.
    //
    // At lg it must go back to stretching: one row, two columns, and a rail that
    // stopped at the height of its facets would leave its wash and its seam
    // hanging in mid-page.
    // 🛑 `print:block`, and the rail is `print:hidden` below. A filter rail is
    // CONTROLS, not content — the same reason the global sheet drops the admin
    // header — and `lg:` resolves against the PAPER width in print media (§91),
    // so without this a printed list gets a 220px column of ticked checkboxes
    // down the left of every sheet. Both classes live here so every list gets
    // them.
    <div className="grid flex-1 content-start grid-cols-1 lg:content-stretch lg:grid-cols-[220px_1fr] print:block">
      {/* The rail carries a wash, not just a seam (§64): with a border alone it
          is the same colour as the list beside it, and the two-column structure
          rests on one hairline. --bg-recessed measures 1.193:1 in light and
          1.129:1 in dark against that ground. */}
      {/* `max-lg:hidden`, not `hidden lg:block`, so `print:hidden` still wins
          on paper, where `lg:` reads the sheet's width. */}
      <aside className={`border-b border-border bg-recessed p-5 lg:border-b-0 lg:border-r print:hidden ${toolsFromLg && !hasFilters ? "max-lg:hidden" : ""}`}>
        {/* The tools and the rule under them are a section of the rail like any
            other, with the space around them the facet groups below keep
            (`space-y-5`). Flush, Files would read as "Pages / Files / FOLDERS"
            in one block.
            🛑 lg ONLY. Below it the rail is a band above the list, not a column
            beside it, and every extra pixel is dead space before the list starts. */}
        {hasTools && toolsFold && (
          <>
            <button type="button" onClick={() => setToolsOpen((o) => !o)} className="kicker flex min-h-11 w-full items-center justify-between lg:hidden" aria-expanded={toolsOpen}>
              Tools <span aria-hidden="true">{toolsOpen ? "▴" : "▾"}</span>
            </button>
            <div className={`${toolsOpen ? "block" : "hidden"} mb-2 space-y-5 lg:mb-5 lg:block`}>{tools}</div>
          </>
        )}
        {hasTools && !toolsFold && <div className="lg:mb-5 lg:space-y-5">{tools}</div>}
        {hasFilters && (
          <>
            <button
              ref={triggerRef}
              type="button"
              onClick={() => setOpen(true)}
              // 44px (§61). It is only rendered below lg, which is where the
              // rule applies, so there is nothing to scope.
              className="kicker flex min-h-11 w-full items-center justify-between lg:hidden"
              aria-haspopup="dialog"
              aria-expanded={open}
            >
              <span>Filters{active > 0 ? ` · ${active}` : ""}</span> <span aria-hidden="true">▾</span>
            </button>
            {/* ONE render of the facets. Below lg this wrapper is the sheet
                (a scrim, and a surface only as tall as its filters); at lg it
                is a plain block, the rail. */}
            <div className={`${open ? "max-lg:fixed max-lg:inset-0 max-lg:z-[60] max-lg:flex max-lg:items-end" : "max-lg:hidden"} lg:block`}>
              {open && <button type="button" aria-hidden tabIndex={-1} className="absolute inset-0 cursor-default bg-[var(--dialog-scrim)] lg:hidden" onClick={close} />}
              <div
                ref={surfaceRef}
                role={open ? "dialog" : undefined}
                aria-modal={open ? true : undefined}
                aria-label={open ? "Filters" : undefined}
                className="max-lg:relative max-lg:flex max-lg:max-h-[90vh] max-lg:w-full max-lg:flex-col max-lg:rounded-t-[var(--radius-lg)] max-lg:bg-surface max-lg:shadow-[var(--shadow-e3)]"
              >
                <div className="flex items-center justify-between border-b border-border px-6 py-3 lg:hidden">
                  <h2 className="font-serif text-ui-section font-semibold">Filters</h2>
                  <button type="button" data-sheet-close onClick={close} aria-label="Close filters" className="flex h-11 w-11 items-center justify-center text-ui-page leading-none text-foreground-muted">
                    ✕
                  </button>
                </div>
                <div className="mt-4 space-y-5 max-lg:mt-0 max-lg:overflow-y-auto max-lg:px-6 max-lg:py-4 lg:mt-0">{sidebar}</div>
                <div className="flex items-center gap-3 border-t border-border bg-sunken px-6 py-3 lg:hidden">
                  {active > 0 && sheet?.onClear && (
                    <button type="button" onClick={sheet.onClear} className="btn btn-tertiary shrink-0">
                      Clear {active}
                    </button>
                  )}
                  <button type="button" onClick={close} className="btn btn-primary w-full">
                    {showLabel}
                  </button>
                </div>
              </div>
            </div>
          </>
        )}
      </aside>
      <div className="flex min-w-0 flex-col">{children}</div>
    </div>
  );
}

// Sidebar header with a Clear control, shown when any facet is active.
//
// 🛑 THE KICKER IS `lg:` ONLY, and that is the whole shape of this component.
// Below lg the rail is already behind the "Filters ▾" disclosure above, so this
// would print a SECOND heading straight under the first: "FILTERS ▴", then
// "FILTER", then the first group. The disclosure's own label is
// the heading at that width. At lg there is no disclosure, and the kicker is what
// separates the rail's TOOLS from its facets — the Files folder tree sits above
// it and is navigation rather than a facet (docs/facets.md), so there it earns
// its place. The public rail made the same call the other way up:
// FilterSheet.astro's header is `lg:hidden` and the desktop rail has no heading
// at all, because "on the rail the groups speak for themselves" — it has no tools
// above them to be separated from.
//
// Clear survives at both widths: hiding it with the kicker would leave a phone
// with no way to clear a rail but to untick every box. So the ROW renders below
// lg only when there is something to clear — an always-present empty row would
// add `space-y-5` of dead space above the first group. `ml-auto` rather than
// `justify-between` because below lg Clear is the row's only child, and
// `justify-between` would put it against the left edge.
export function FacetHeader({ hasFilters, onClear }: { hasFilters: boolean; onClear: () => void }) {
  return (
    <div className="hidden items-center lg:flex">
      <div className="kicker hidden lg:block">Filter</div>
      {hasFilters && (
        // 44px (§61) unless the pointer is a mouse, and then its rail size.
        // Alone in its row below lg, it is the only way out of a filtered list.
        <button type="button" onClick={onClear} className="ml-auto min-h-11 text-ui-xs text-primary hover:underline pointer-fine:min-h-0">
          Clear
        </button>
      )}
    </div>
  );
}

/**
 * The row under an admin list: which slice is on screen, and the controls to
 * move through the rest. Shared by Activity, People and Articles so the copy,
 * the arrows and the spacing cannot drift apart.
 *
 * 🛑 THE LINE MUST NOT DEPEND ON HOW BIG THE NUMBERS ARE. At 390px the count and
 * the controls share about 375px, and the controls are ~150px of that with
 * `white-space: nowrap` buttons. "SHOWING 1–25 OF 27" fits; the same line on the
 * last page of a five-digit trail — "SHOWING 12326–12345 OF 12345" — does not,
 * and would wrap the count onto a second line under the buttons. The Society's
 * audit trail reaches five digits quickly; the seed keeps it at two, so the
 * gate cannot see this.
 *
 * Four things hold the row together, in order of who does the work:
 *  1. The page indicator ("494/494") is `hidden` below `sm`. It is the widest
 *     thing that is also REDUNDANT there — "12326–12345 OF 12345" beside it
 *     already says which page this is — and dropping it hands the count about
 *     60px, which is the difference between fitting and not. Don't put it back
 *     on the phone to "restore parity": that is the change that makes the line
 *     wrap, and dropping it there is settled.
 *  2. `sr-only sm:not-sr-only` on the verb. Below `sm` the line reads
 *     "1–25 OF 12345" — eight characters shorter again — while a screen reader
 *     still hears the full sentence and the desktop wording is untouched.
 *  3. `truncate` (so, `white-space: nowrap`) on the count. A wrap is the failure
 *     being fixed, so the box is not allowed to have two lines at any width.
 *  4. `min-w-0` on the count and `shrink-0` on the controls. Past about a
 *     million entries the count would run out of room even shortened; it then
 *     ellipsises rather than pushing the controls off the screen, because a
 *     pager whose Next is unreachable is worse than a clipped number.
 */
export function ListPager({
  total,
  page,
  pageSize,
  onPage,
  emptyLabel = "NO MATCHES",
}: {
  /** Every row the filter matched — the SERVER's count where the list pages at
   *  the database, not the length of the page on screen. */
  total: number;
  page: number;
  pageSize: number;
  onPage: (next: number) => void;
  /** What stands in for the count when nothing matched. */
  emptyLabel?: string;
}) {
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(0, page), pageCount - 1);
  const startIdx = safePage * pageSize;
  return (
    <div className="flex items-center justify-between gap-3 px-4 py-3 text-ui-xs text-foreground-subtle lg:px-7">
      <span className="mono min-w-0 truncate tracking-[0.1em]">
        {total === 0 ? (
          emptyLabel
        ) : (
          <>
            <span className="sr-only sm:not-sr-only">SHOWING </span>
            {startIdx + 1}–{Math.min(startIdx + pageSize, total)} OF {total}
          </>
        )}
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        <button type="button" disabled={safePage === 0} onClick={() => onPage(Math.max(0, safePage - 1))} className="btn btn-ghost px-2.5 py-1.5 text-ui-xs">
          ‹ Prev
        </button>
        <span className="mono hidden text-ui-xs sm:inline">
          {safePage + 1}/{pageCount}
        </span>
        <button
          type="button"
          disabled={safePage >= pageCount - 1}
          onClick={() => onPage(Math.min(pageCount - 1, safePage + 1))}
          className="btn btn-ghost px-2.5 py-1.5 text-ui-xs"
        >
          Next ›
        </button>
      </div>
    </div>
  );
}

// One faceted dimension: a titled group of checkboxes, each with a live count.
// Options with no matches (and not ticked) are dropped — an empty option is noise.
//
// Smart-hide: a group showing ONE option or fewer can't offer a choice, so the
// whole group is hidden — ticked or not (clear via "Clear filters" / switching
// view). Consistent everywhere: e.g. with no contacts, "Category" only ever has
// the member option, so it's hidden under Everyone AND under Active/Former members;
// "Visibility" hides while everything's published, and reappears once a draft exists.
//
// Long-list rule (the site-wide house rule — docs/facets.md, shared with the
// public rails via src/lib/facets.ts): a group shows at most ADMIN_FACET_VISIBLE
// options, then a "More (N)" expander reveals the rest, so a big facet (e.g. the
// Journal Issue list) can't run off the bottom. Ticked options past the cut stay
// visible.
//
// 🛑 THREE, NOT THE `FACET_LIMIT` TEN, matching /find-a-therapist: the same
// filter rules on both sides. At ten, People's Country group lists ten
// countries and makes the rail far longer than it needs to be, while every
// other group there is under the cap anyway.
//
// `minHidden: 3` comes with it: an expander occupies the row an option would
// have used, so "More (1)" or "More (2)" costs a click and saves nothing. A
// group of five or fewer therefore still shows everything, so a cap of three
// does NOT put an expander on every four-option group in the admin.
const ADMIN_FACET_VISIBLE = 3;
const ADMIN_FACET_MIN_HIDDEN = 3;
/** Will FacetGroup render these items? The same rule it applies itself, from the
 *  same function — exported so a list can drop its FILTER header (and the whole
 *  rail) when every group would hide, rather than leave a naked "Filter" kicker
 *  touching the tools box. */
export const facetGroupShows = (items: { checked: boolean; count: number }[], visibility: FacetGroupVisibility = {}): boolean =>
  facetGroupRenders(
    items.map((it) => ({ ...it, selected: it.checked })),
    visibility,
  );

export function FacetGroup({
  title,
  items,
  workQueue = false,
  footer,
  search,
}: {
  title: string;
  /** `title` is an optional one-line explanation shown as a native tooltip —
   *  for a facet naming a state staff have not met before (the Filing axis:
   *  what "Archived" actually does to a record). Most facets don't need one and
   *  shouldn't have one; a tooltip on "UK" is noise. */
  /**
   * `countLabel` REPLACES the number in the rail while leaving `count` to do its
   * job — the ≤1-option rule, the "already ticked stays visible" rule and the
   * More (N) split all read `count` and none of them renders it.
   *
   * 🛑 IT EXISTS FOR A REPORT THAT MAY NOT PUBLISH ITS OWN COUNTS. Equality
   * monitoring refuses to draw any view fewer than five people match, and a rail
   * reading "Scotland 3" beside a ticked "Woman" would publish exactly the figure
   * the refusal withholds. The option still has to render, and still has to
   * untick, so it renders with a dash. Nothing else passes it.
   */
  items: { id: string; label: string; title?: string; checked: boolean; count: number; countLabel?: string; onToggle: () => void }[];
  /** This group is somebody's work queue, so ONE waiting item is worth a group.
   *  See `facetGroupRenders` in src/lib/facets.ts for why the general ≤1 rule
   *  does not apply to a queue, and docs/facets.md rule 3. */
  workQueue?: boolean;
  /** A control that belongs to the group's ticks, drawn under them and gone
   *  with the group: People's Attended period. */
  footer?: ReactNode;
  /** A search box inside the group, named by this ("Find an event"), for a
   *  group whose options grow without end: People's Spoke at. It shows only
   *  while the group has more options than it shows, the same test that draws
   *  the "More (N)" expander, so a short group never carries an empty box. */
  search?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const live = liveFacetOptions(items.map((it) => ({ ...it, selected: it.checked })));
  if (!facetGroupRenders(live, { workQueue })) return null;
  const cap = { limit: ADMIN_FACET_VISIBLE, minHidden: ADMIN_FACET_MIN_HIDDEN };
  const searching = query.trim() !== "";
  const showSearch = !!search && (searching || facetView(live, cap).hidden.length > 0);
  // Ticked options stay whatever is typed (`facetSearch`); `matched` is only
  // the ones the words found, for Enter and for "No matches".
  const found = showSearch ? facetSearch(live, query) : live;
  const matched = searching ? found.filter((it) => facetOptionMatches(it.label, query)) : found;
  const { visible, hidden } = facetView(found, { open, ...cap });

  // The search-bar keys (docs/keyboard.md): Esc clears, ↓ goes into the
  // options and ↑ from the first comes back, Enter ticks the first match.
  const boxes = () => [...(listRef.current?.querySelectorAll<HTMLInputElement>("input[type=checkbox]") ?? [])];
  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape" && query) {
      e.preventDefault();
      e.stopPropagation();
      setQuery("");
    } else if (e.key === "ArrowDown") {
      const first = boxes()[0];
      if (first) {
        e.preventDefault();
        first.focus();
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      const first = matched[0];
      if (searching && first && !first.checked) first.onToggle();
    }
  };
  const onOptionKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!showSearch || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
    const all = boxes();
    const at = all.indexOf(e.currentTarget);
    if (at < 0) return;
    e.preventDefault();
    if (e.key === "ArrowDown") all[at + 1]?.focus();
    else (at === 0 ? searchRef.current : all[at - 1])?.focus();
  };

  return (
    // Labelled, so the group is addressable — by a screen reader, which heard an
    // unnamed run of checkboxes, and by a test. Without it, asking for the Gift
    // Aid GROUP and asking for the Gift Aid OPTION are the same query, because a
    // facet's title and one of its options can be the same word.
    <div role="group" aria-label={title}>
      <div className="kicker mb-1.5">{title}</div>
      {showSearch && (
        // The list search bar's shape at rail size: the ⌕ hint, a × once
        // there is text. `.field`'s 44px unless the pointer is a mouse, where the rail is a
        // thumb's; at lg the rail's own size, beside 12px options.
        <div className="relative mb-1.5">
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onSearchKey}
            aria-label={search}
            placeholder={`⌕  ${search}…`}
            className="field w-full pl-2.5 pr-7 text-ui-xs pointer-fine:h-8 [&::-webkit-search-cancel-button]:appearance-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => {
                setQuery("");
                searchRef.current?.focus();
              }}
              aria-label={`Clear ${title} search`}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-foreground-subtle hover:text-primary"
            >
              ×
            </button>
          )}
        </div>
      )}
      {/* Each option's whole row is the target: 44px unless the pointer is a mouse, where the rail
          is a thumb's; 24px at lg (WCAG 2.5.8), rows touching. */}
      <div ref={listRef} className="flex flex-col text-ui-xs">
        {visible.map((it) => (
          <label key={it.id} title={it.title} className="flex min-h-11 cursor-pointer items-center gap-1.5 pointer-fine:min-h-6">
            <input type="checkbox" checked={it.checked} onChange={it.onToggle} onKeyDown={onOptionKey} />
            <span className="flex-1">{it.label}</span>
            <span className="mono text-foreground-subtle">{it.countLabel ?? it.count}</span>
          </label>
        ))}
        {searching && matched.length === 0 && <span className="text-foreground-subtle">No matches</span>}
      </div>
      {(open || hidden.length > 0) && (
        <button type="button" onClick={() => setOpen((v) => !v)} className="mt-0 min-h-11 text-ui-xs text-primary hover:underline pointer-fine:mt-1.5 pointer-fine:min-h-auto" aria-expanded={open}>
          {open ? "Less" : `More (${hidden.length})`}
        </button>
      )}
      {footer}
    </div>
  );
}

// Toggle a value in/out of an array — the standard facet onToggle. Keeps the
// per-list reducers terse and identical.
export const toggleIn = <T,>(arr: T[], v: T): T[] => (arr.includes(v) ? arr.filter((x) => x !== v) : [...arr, v]);
