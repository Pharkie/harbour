import { useEffect, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";

import { ReorderableList, type ReorderControls } from "./ReorderableList";
import { lbl } from "./field-styles";
import { FilingMenu, type FilingItem } from "./record/FilingMenu";
import { ChevronRight, MoreHorizontal } from "./icons";
import { PAGE_PUBLISH_LABEL, PAGE_UNPUBLISH_LABEL } from "../lib/site-blocks";
import { repeatedNavEntries, type NavTreeEntry } from "../lib/site-nav";

/**
 * One thing a row can do to its page: move it, publish it, take it off.
 * `RowCells` draws them: the visibility act inline from `xl`, everything else
 * in the row's ⋯ menu, so the menu cannot offer an act the row does not.
 */
export type RowAct = { key: string; label: string; aria: string; danger?: boolean; disabled?: boolean; onSelect: () => void };

/** What a row's page-visibility act is: the screen's answer, drawn as a `RowAct`. */
export type Visibility = { name: string; published: boolean; disabled: boolean; onPublish: () => void; onUnpublish: () => void };

export const visibilityAct = (v: Visibility): RowAct =>
  v.published
    ? { key: "unpublish", label: PAGE_UNPUBLISH_LABEL, aria: `Unpublish ${v.name}`, danger: true, disabled: v.disabled, onSelect: v.onUnpublish }
    : { key: "publish", label: PAGE_PUBLISH_LABEL, aria: `Publish ${v.name}`, disabled: v.disabled, onSelect: v.onPublish };

/**
 * Where a row's page is edited: "Edit here", "Edit in Journal", "Edit in
 * Committee", or why it cannot be ("Generated", "Built in code"). `to` is
 * where the row's NAME goes, null where this role has nowhere to go (a section
 * it cannot reach, a page nobody edits), so the name and the Edit column can
 * never point two ways.
 */
export type EditPlace = { label: string; to: string | null; here: boolean };

/**
 * The site's navigation, drawn as the tree it is and edited in place: the top
 * menu and both section rails, under and inside each other exactly as the site
 * draws them.
 *
 * 🛑 NOT THE FOOTER. The footer is a list of links on its own screen, Website →
 * Footer (`WebsiteFooter.tsx`).
 *
 * 🛑 THE TOP MENU IS THE FIRST LEVEL OF THIS TREE, not a table above it: two
 * editors for one tree would draw the same row twice, in two shapes, with two
 * ways to move it (docs/site-navigation.md).
 *
 * 🛑 NO WORDING COLUMN. A row is called what its page is called (`navLabel`),
 * so one page cannot be called two things, and renaming a page happens in its
 * editor, which the row's name opens.
 *
 * 🛑 ONE LIST PER PARENT, WHICH IS THE SHAPE `ReorderableList` TAKES, and a
 * drag therefore reorders SIBLINGS only. Governance's six documents can be put
 * in any order without ever being offered a drop beside the Publications group,
 * because they are a different list. Moving BETWEEN levels is "Move to…" —
 * `ReorderableList` is one-dimensional by construction, and a cross-level drag
 * is the one thing a keyboard cannot do at all (docs/keyboard.md).
 *
 * 🛑 A ROW CARRIES ITS OWN SUBTREE, which is why this is a `<ul>` of `<li>`s and
 * not a `<table>`. A table's rows are siblings whatever the indent says, so a
 * level's rows would all have to be contiguous and About's rail could not sit
 * under About. Nesting a list inside its `<li>` is what a tree IS — and it makes
 * the drag right for free: dragging About dims and moves its whole rail,
 * because the rail is inside the row being dragged.
 *
 * 🛑 NO INSTRUCTIONS ON SCREEN. docs/copy-style.md bans a sentence under a
 * control, and a tree is the archetype of a screen somebody wants to caption.
 * The screen IS the tree: a row says what it is called and where it goes, and
 * carries a word only where the state is a surprise.
 */

/** Children of one parent, in order. */
export const childrenOf = (tree: readonly NavTreeEntry[], parentId: string | null, root: "menu" | "footer"): NavTreeEntry[] =>
  tree.filter((e) => e.root === root && e.parentId === parentId).sort((a, b) => a.position - b.position);

/** Everything under an entry, at any depth — what a move carries with it. */
export const descendantsOf = (tree: readonly NavTreeEntry[], id: string): NavTreeEntry[] =>
  tree.filter((e) => e.parentId === id).flatMap((c) => [c, ...descendantsOf(tree, c.id)]);

/** The entries a page already has a row for (`repeatedNavEntries`). */
export const repeatedEntries = repeatedNavEntries;

export type NavTreeHandlers = {
  /** Entries a page already has a row for (`repeatedEntries`). */
  repeats: ReadonlySet<string>;
  /**
   * The search: the ids the tree may draw, or null when nobody is searching.
   *
   * 🛑 A SET, NOT A PREDICATE, because a row matches if a DESCENDANT matches —
   * "advertising" has to leave About and Publications on screen or the result
   * is a row with no place. Working that out per node inside the render would
   * be the same walk once per level; the screen does it once and hands over the
   * answer.
   *
   * 🛑 AND A FILTERED LEVEL CANNOT BE REORDERED. `ReorderableList` hands back
   * the whole list it was given, so dragging inside two visible rows of six
   * would save an order that silently dropped four. The grips stay in their
   * column and go quiet, which is `disabled` — a control that vanishes while
   * you type reads as a screen that has broken.
   */
  visible: ReadonlySet<string> | null;
  /**
   * What state the row's PAGE is in, in the Pages screen's own vocabulary —
   * Published, Unpublished, Generated, Built in code, or a link to wherever the
   * page is owned.
   *
   * 🛑 GIVEN BY THE SCREEN, NOT COMPUTED HERE. A status is a fact about a page
   * and this component holds ENTRIES: the two are joined by `pageId`, and the
   * join needs the page list, the signed-in role (an "Edit in Membership tiers"
   * link a role cannot follow is worse than none) and the generated/coded
   * tables. Passing the answer in keeps this component about the tree.
   */
  statusOf: (entry: NavTreeEntry) => ReactNode;
  /** Where the row's name goes: the page's own screen (the editor, or the
   *  small screen of a page edited elsewhere). Null for a rail heading. */
  nameToOf: (entry: NavTreeEntry) => string | null;
  /** Where the row's page is edited (`EditPlace`). Null for a rail heading. */
  editOf: (entry: NavTreeEntry) => EditPlace | null;
  /** Reorder mode: the grips and arrows are drawn, and a row click is not a way in. */
  reordering: boolean;
  onReorder: (root: "menu", parentId: string | null, ids: string[]) => void | Promise<unknown>;
  /** Whether a row with rows under it is open. Every one starts shut. */
  isOpen: (id: string) => boolean;
  onToggle: (id: string) => void;
};

/**
 * 🛑 ONE LAYOUT FROM 375 TO 1440 THAT GIVES THINGS UP IN A SET ORDER (rulings of
 * 27–28 Nov: "choose which columns to hide as the width narrows rather than
 * having two completely different layouts"). Every row at every width is one
 * line: grip, page, and the row's ⋯ menu in a fixed last column. Columns join
 * as the width allows, each where the step before it stops fitting:
 *
 *   base   grip · page · ⋯                     (status tag on the address line)
 *   sm     + Status                            640: the tag needs its own 7rem
 *   md     + Edit + Order (↑ ↓)                768: 9.5rem and 5.75rem more
 *   xl     + View + Publish/Unpublish inline   1280: the page column keeps
 *                                              "Information for contributors"
 *
 * What a narrower row gives up goes into its ⋯ menu, never off the screen:
 * Open below `xl`, Move up and Move down below `md`, Publish or Unpublish
 * below `xl`. Move to… is always there.
 *
 * 🛑 EVERY COLUMN BUT THE PAGE IS A FIXED WIDTH, and that is what makes the
 * screen read as one list. Each level of the tree is its own `<ul>` and so its
 * own grid; an `auto` column would be measured against one level's contents.
 * The touch widths are 44px (§61); a mouse gets 24px (`pointer-fine`), which
 * the custom properties carry so the templates are written once.
 *
 * `minmax(0,1fr)` and not `1fr`: a bare `1fr` refuses to go below its
 * content's min-width, and the longest address would push the row wide.
 */
export const NAV_GRID = [
  "grid items-center gap-x-2 md:gap-x-3",
  "[--g:2.75rem] [--m:2.75rem] [--o:5.75rem] [--i:1rem] pointer-fine:[--g:1.75rem] pointer-fine:[--m:2rem] pointer-fine:[--o:3.5rem] pointer-fine:[--i:1.5rem]",
  "grid-cols-[var(--g)_minmax(0,1fr)_var(--m)]",
  "sm:grid-cols-[var(--g)_minmax(0,1fr)_7rem_var(--m)]",
  "md:grid-cols-[var(--g)_minmax(0,1fr)_7rem_9.5rem_var(--o)_var(--m)]",
  "xl:grid-cols-[var(--g)_minmax(0,1fr)_7rem_9.5rem_3.5rem_var(--o)_6.5rem_var(--m)]",
].join(" ");
const GRID = NAV_GRID;

/** The Pages screen's rows: name and address, status, nothing else. The whole
 *  row opens the page's own screen; where it is edited, Open on the site, where
 *  it sits and Unpublish are on that screen. */
export const SLIM_GRID = [
  "grid items-center gap-x-2 md:gap-x-3",
  "[--i:1rem] pointer-fine:[--i:1.5rem]",
  "grid-cols-[minmax(0,1fr)]",
  "sm:grid-cols-[minmax(0,1fr)_7rem]",
].join(" ");

/** The same row in Reorder mode: the grip and the order arrows join it. */
export const REORDER_GRID = [
  "grid items-center gap-x-2 md:gap-x-3",
  "[--g:2.75rem] [--o:5.75rem] [--i:1rem] pointer-fine:[--g:1.75rem] pointer-fine:[--o:3.5rem] pointer-fine:[--i:1.5rem]",
  "grid-cols-[var(--g)_minmax(0,1fr)_var(--o)]",
  "sm:grid-cols-[var(--g)_minmax(0,1fr)_7rem_var(--o)]",
].join(" ");

/**
 * A slim row's box: the grid, and the row as one target. A click anywhere in it
 * that is not already a link or a button opens the page's screen (or, on a
 * section row, opens or shuts the section: `onActivate`), with a hover and focus
 * highlight. 🛑 THE NAME STAYS A REAL CONTROL: a link on a page row, a
 * show/hide button on a section row. That is the keyboard, screen-reader and
 * open-in-a-new-tab way in; the row click is a convenience on top, and never
 * fires in Reorder mode (where a click is a grab).
 */
function SlimRow({ to, onActivate, reorder, children }: { to: string | null; onActivate?: () => void; reorder?: boolean; children: ReactNode }) {
  const navigate = useNavigate();
  const clickable = (to !== null || onActivate !== undefined) && !reorder;
  return (
    // The row click is a convenience over the name link, which is the keyboard
    // and screen-reader way in; a second tab stop per row would double the list.
    // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions
    <div
      className={`${reorder ? REORDER_GRID : SLIM_GRID} ${clickable ? "-mx-2 cursor-pointer rounded px-2 hover:bg-hover has-[:focus-visible]:bg-hover has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--action)]" : ""}`}
      onClick={
        clickable
          ? (e) => {
              if ((e.target as HTMLElement).closest("a,button,input,select,textarea,[role=button]")) return;
              if (window.getSelection()?.toString()) return;
              if (onActivate) onActivate();
              else if (to !== null) navigate(to);
            }
          : undefined
      }
    >
      {children}
    </div>
  );
}

/** Which columns a cell is, by the step that brings it in. `display: none`
 *  takes a cell out of the grid, so the ones present flow into the template
 *  the width has. */
const CELL = {
  grip: "flex items-center justify-center [&_svg]:size-5",
  name: "min-w-0",
  status: "hidden min-w-0 sm:block",
  edit: "hidden min-w-0 truncate text-ui-sm text-foreground-subtle md:block",
  view: "hidden xl:flex",
  order: "hidden items-center md:flex [&_button]:text-ui",
  // Reorder mode keeps its arrows at every width: no menu holds them.
  orderSlim: "flex items-center [&_button]:text-ui",
  inline: "hidden xl:flex xl:justify-end",
  menu: "relative flex justify-end",
};

/** The page's name: the strongest thing in the row, and its way in. 44px to a
 *  finger (§61), but drawn at its line's height: the target reaches 10px into
 *  the row's padding and the address line under it, which are not controls,
 *  so the row does not open a gap between the name and its address. */
const NAME = "relative flex min-w-0 items-center text-small font-medium no-underline min-h-11 -my-2.5 pointer-fine:my-0 pointer-fine:min-h-6";

/** Whether the window is at least `px` wide, kept current: what the row's ⋯
 *  menu leaves out because the row shows it. */
function useMinWidth(px: number): boolean {
  const query = `(min-width: ${px}px)`;
  const [on, setOn] = useState(() => typeof window !== "undefined" && window.matchMedia(query).matches);
  useEffect(() => {
    const mq = window.matchMedia(query);
    const onChange = () => setOn(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [query]);
  return on;
}

/**
 * A row's fold: open or shut with its toggle, or a leaf, which keeps the
 * toggle's width so its name lines up with its siblings'. Absent on a screen
 * with no tree (Journal → Pages).
 */
export type Fold = { open: boolean; onToggle: () => void; pages: number } | "leaf";

/** The fold's place in the name cell: 44px to a finger, 24px to a mouse. */
const FOLD = "flex size-11 shrink-0 items-center justify-center pointer-fine:size-6";

function FoldToggle({ fold }: { fold: Fold }) {
  if (fold === "leaf") return <span className={FOLD} aria-hidden />;
  // Decorative: the row's name is the show/hide button, and a click here
  // reaches the row, which does the same.
  return (
    <span className={`${FOLD} -my-2.5 text-foreground-subtle pointer-fine:my-0`} aria-hidden>
      <span className={`flex transition-transform ${fold.open ? "rotate-90" : ""}`}>
        <ChevronRight />
      </span>
    </span>
  );
}

/** The six cells after the grip: one row's whole drawing, for a tree row and a
 *  plain one alike, so the two cannot drift. */
function RowCells({
  grip,
  depth = 0,
  fold,
  name,
  slug,
  status,
  edit,
  openHref,
  arrows,
  step,
  acts,
  nameTo,
  slim,
  reorder,
  homeTag,
}: {
  grip: ReactNode;
  depth?: number;
  fold?: Fold;
  name: string;
  slug: string | null;
  status: ReactNode;
  edit: EditPlace | null;
  openHref: string | null;
  arrows: ReactNode;
  step: ReorderControls["step"];
  acts: readonly RowAct[];
  /** Where the name goes, where that is not the edit place. */
  nameTo?: string | null;
  slim?: boolean;
  reorder?: boolean;
  /** The row is a section's own page: say so, so it never reads as the section row above it. */
  homeTag?: boolean;
}) {
  const to = nameTo !== undefined ? nameTo : edit?.to;
  const wide = useMinWidth(1280);
  const mid = useMinWidth(768);
  const visibility = acts.find((a) => a.key === "publish" || a.key === "unpublish");
  const others = acts.filter((a) => a !== visibility);

  // 🛑 THE MENU HOLDS WHAT THIS WIDTH'S ROW DOES NOT SHOW, in the row's own
  // order: Open, the two moves, Move to…, then Publish or Unpublish (crimson,
  // last).
  const items: FilingItem[] = [];
  if (!wide && openHref !== null) items.push({ key: "open", label: "Open on the site ↗", onSelect: () => window.open(openHref, "_blank", "noreferrer") });
  // Only the moves there are: a first row has no Move up (an absent control
  // is honest where a dead one is not).
  if (!mid && step?.up) items.push({ key: "up", label: "Move up", onSelect: step.up });
  if (!mid && step?.down) items.push({ key: "down", label: "Move down", onSelect: step.down });
  for (const a of others) items.push({ key: a.key, label: a.label, danger: a.danger, onSelect: a.disabled ? undefined : a.onSelect });
  if (!wide && visibility) items.push({ key: visibility.key, label: visibility.label, danger: visibility.danger, onSelect: visibility.disabled ? undefined : visibility.onSelect });

  return (
    <>
      {(!slim || reorder) && <span className={CELL.grip}>{grip}</span>}

      <span className={`${CELL.name} flex items-center gap-1`} style={{ paddingLeft: `calc(${depth} * var(--i))` }}>
        {fold !== undefined && <FoldToggle fold={fold} />}
        <span className="min-w-0 flex-1">
        {/* 🛑 THE NAME IS THE WAY IN: to the editor, or to the section that
            edits the page. Where this role has nowhere to go it stays plain
            text, and the Edit column (or the address line) says why. */}
        {typeof fold === "object" ? (
          <button
            type="button"
            className={`${NAME} text-left text-primary hover:underline${slim && !reorder ? " focus-visible:outline-none" : ""}`}
            aria-expanded={fold.open}
            aria-label={`${fold.open ? "Hide" : "Show"} the pages under ${name}`}
            onClick={fold.onToggle}
          >
            <span className="truncate">{name}</span>
          </button>
        ) : to ? (
          <Link to={to} className={`${NAME} text-primary hover:underline${slim && !reorder ? " focus-visible:outline-none" : ""}`}>
            <span className="truncate">{name}</span>
          </Link>
        ) : (
          <span className={`${NAME} text-foreground`}>
            <span className="truncate">{name}</span>
          </span>
        )}
        {(slug !== null || typeof fold === "object") && (
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            {/* Below `sm` the Status column has gone, so the tag leads the
                address line; below `md` a page edited elsewhere says where.
                🛑 THE ADDRESS IS NEVER CUT: an ellipsis read "/m…" as a broken
                word. The line wraps instead, so "Edit in …" drops below the
                address, and a long address breaks after a slash. */}
            {status && <span className="shrink-0 sm:hidden">{status}</span>}
            {typeof fold === "object" ? (
              // 🛑 A SECTION ROW SAYS HOW MUCH IS UNDER IT, NOT AN ADDRESS: a
              // click here opens the section, and the same address on the page
              // row inside would read as the same thing twice.
              <span className="min-w-0 text-ui-xs text-foreground-subtle">{fold.pages === 1 ? "1 page" : `${fold.pages} pages`}</span>
            ) : (
              <span className="mono min-w-0 text-ui-xs text-foreground-subtle [overflow-wrap:anywhere]">
                {`/${slug}`.split("/").slice(1).map((part, i) => (
                  <span key={i}>
                    /{part}
                    <wbr />
                  </span>
                ))}
              </span>
            )}
            {homeTag && <span className="tag tag-primary shrink-0">Section home page</span>}
            {!slim && edit && !edit.here && <span className="shrink-0 text-ui-xs text-foreground-subtle md:hidden">{edit.label}</span>}
          </span>
        )}
        </span>
      </span>

      <span className={CELL.status}>{status}</span>
      {!slim && (
      <span className={CELL.edit}>
        {edit?.to ? (
          <Link to={edit.to} className="inline-flex min-h-11 items-center text-primary no-underline hover:underline pointer-fine:min-h-6">
            {edit.label}
          </Link>
        ) : (
          edit?.label
        )}
      </span>
      )}

      {slim ? (
        reorder && <span className={CELL.orderSlim}>{arrows}</span>
      ) : (
        <>
      <span className={CELL.view}>
        {openHref !== null && (
          <a href={openHref} target="_blank" rel="noreferrer" className="inline-flex items-center text-ui-sm text-primary no-underline hover:underline min-h-11 pointer-fine:min-h-6" aria-label={`Open ${name} on the site`}>
            Open ↗
          </a>
        )}
      </span>

      <span className={CELL.order}>{arrows}</span>

      <span className={CELL.inline}>
        {visibility && (
          <button type="button" className={`btn btn-sm w-full ${visibility.danger ? "btn-destructive" : "btn-ghost"}`} disabled={visibility.disabled} aria-label={visibility.aria} onClick={visibility.onSelect}>
            {visibility.label}
          </button>
        )}
      </span>

      <span className={CELL.menu}>{items.length > 0 && <FilingMenu items={items} label="More" kind="Page" subject={name} icon={<MoreHorizontal />} />}</span>
        </>
      )}
    </>
  );
}

function Row({ entry, depth, fold, controls, h, own }: { entry: NavTreeEntry; depth: number; fold: Fold; controls: ReorderControls; h: NavTreeHandlers; own?: boolean }) {
  // A section row folds; only a page row opens a page.
  const to = typeof fold === "object" ? null : h.nameToOf(entry);
  return (
    <SlimRow to={to} onActivate={typeof fold === "object" ? fold.onToggle : undefined} reorder={h.reordering}>
      <RowCells
        grip={controls.grip}
        depth={depth}
        fold={fold}
        name={entry.label}
        slug={entry.slug}
        status={h.statusOf(entry)}
        edit={h.editOf(entry)}
        openHref={null}
        arrows={controls.arrows}
        step={controls.step}
        acts={[]}
        nameTo={to}
        slim
        reorder={h.reordering}
        homeTag={own}
      />
    </SlimRow>
  );
}

/** How many page rows sit under a section: its own page and every row drawn
 *  below it, at any depth. */
function pagesUnder(tree: readonly NavTreeEntry[], entry: NavTreeEntry, root: "menu", h: NavTreeHandlers): number {
  const kept = (e: NavTreeEntry) => (!h.visible || h.visible.has(e.id)) && !h.repeats.has(e.id);
  const below = (id: string): number => childrenOf(tree, id, root).filter(kept).reduce((n, c) => n + 1 + below(c.id), 0);
  return (entry.slug !== null ? 1 : 0) + below(entry.id);
}

/** The section's own page row is not draggable: no grip, no arrows. */
const NO_CONTROLS = { grip: null, arrows: null, step: null } as unknown as ReorderControls;

function Level({
  tree,
  parentId,
  root,
  depth,
  h,
}: {
  tree: readonly NavTreeEntry[];
  parentId: string | null;
  root: "menu";
  depth: number;
  h: NavTreeHandlers;
}) {
  const items = childrenOf(tree, parentId, root).filter((e) => !h.visible || h.visible.has(e.id)).filter((e) => !h.repeats.has(e.id));
  // 🛑 NO "ADD A PAGE HERE…" AT THE FOOT OF A LEVEL. New page is the one way
  // in and asks where the page goes (`navPlacements` offers every place); a
  // page that already exists gets there with "Move to…" or, from "Not in any
  // menu", "Add to menu…".
  if (!items.length) return null;
  return (
    <ul className="m-0 list-none p-0">
      <ReorderableList
        items={items}
        keyOf={(e) => e.id}
        nameOf={(e) => e.label}
        onReorder={(next) => h.onReorder(root, parentId, next.map((e) => e.id))}
        disabled={h.visible !== null}
        rowAs="li"
        rowClassName="border-b border-border py-1.5 last:border-b-0"
        // 🛑 THE ROW'S OWN ADDRESS, AS AN ATTRIBUTE. A row CONTAINS its rail,
        // so the text inside a row is a fourth thing entirely, and one page can
        // sit in the menu and in a rail at once. Naming a row by its slug,
        // inside its block, is the only selector that means one row.
        rowAttrs={(e) => ({ "data-nav-row": e.id, "data-nav-depth": String(depth), "data-nav-slug": e.slug ?? "" })}
      >
        {(entry, controls) => {
          // 🛑 A SEARCH OPENS EVERYTHING IT KEEPS: a match folded inside a shut
          // row would be a result nobody can see.
          const kids = childrenOf(tree, entry.id, root).some((e) => (!h.visible || h.visible.has(e.id)) && !h.repeats.has(e.id));
          const open = kids && (h.visible !== null || h.isOpen(entry.id));
          const fold: Fold = kids ? { open, onToggle: () => h.onToggle(entry.id), pages: pagesUnder(tree, entry, root, h) } : "leaf";
          return (
            <>
              <Row entry={entry} depth={depth} fold={fold} controls={controls} h={h} />
              {/* The subtree lives INSIDE the row, so it moves with it. */}
              {open && (
                <>
                  {/* 🛑 THE SECTION'S OWN PAGE is the first row inside it, drawn
                      like any page row: the section row only folds. A heading has
                      no page of its own. */}
                  {entry.slug !== null && (
                    <ul className="m-0 list-none p-0">
                      <li className="list-none border-b border-border py-1.5" data-nav-own={entry.id} data-nav-slug={entry.slug}>
                        <Row entry={entry} depth={depth + 1} fold="leaf" controls={NO_CONTROLS} h={h} own />
                      </li>
                    </ul>
                  )}
                  <Level tree={tree} parentId={entry.id} root={root} depth={depth + 1} h={h} />
                </>
              )}
            </>
          );
        }}
      </ReorderableList>
    </ul>
  );
}

/** The column headings, from `sm`, each shown at the step its column is. */
export function Headings({ slim, reorder }: { slim?: boolean; reorder?: boolean } = {}) {
  return (
    <div className={`${slim ? (reorder ? REORDER_GRID : SLIM_GRID) : GRID} max-sm:hidden border-b border-border pb-2`}>
      {(!slim || reorder) && (
        <span className={CELL.grip}>
          {/* The six dots are the label (docs/copy-style.md); this is for a screen
              reader, which has no glyph to recognise. */}
          <span className="sr-only">Reorder</span>
        </span>
      )}
      <span className={`${CELL.name} ${lbl}`}>Page</span>
      <span className={`${CELL.status} ${lbl}`}>Status</span>
      {slim ? (
        reorder && <span className={`${CELL.orderSlim} ${lbl}`}>Order</span>
      ) : (
        <>
          <span className={`${CELL.edit} ${lbl}`}>Edit</span>
          <span className={`${CELL.view} ${lbl}`}>View</span>
          <span className={`${CELL.order} ${lbl}`}>Order</span>
          {/* No heading over Publish and the ⋯ menu: they say what they do, and
              one word over them would end up as "Actions". */}
          <span className={CELL.inline} />
          <span className={CELL.menu} />
        </>
      )}
    </div>
  );
}

/** A group heading on the Pages screen. */
export const GROUP_HEADING = "font-serif text-ui-lg font-semibold";

/**
 * A row for a page the tree does NOT hold — the homepage, a page in no menu, a
 * code route nothing links to. The tree's own cells, with the grip's width
 * left empty: the row has no place to move, and a gap where the grip would be
 * says so more plainly than a disabled one.
 */
export function PlainRow({
  fold,
  name,
  slug,
  openHref,
  status,
  edit,
  acts,
  attrs,
  nameTo,
  slim,
  reorder,
}: {
  /** "leaf" on a screen whose other rows fold, so the names line up. */
  fold?: Fold;
  name: string;
  slug: string;
  /** Where "Open ↗" goes, or null for no link (`siteOpenHref`). */
  openHref: string | null;
  status: ReactNode;
  /** Where it is edited, and where the name goes (`EditPlace`). */
  edit: EditPlace | null;
  acts?: readonly RowAct[];
  attrs?: Record<string, string>;
  nameTo?: string | null;
  slim?: boolean;
  reorder?: boolean;
}) {
  const cells = <RowCells grip={null} fold={fold} name={name} slug={slug} status={status} edit={edit} openHref={openHref} arrows={null} step={null} acts={acts ?? []} nameTo={nameTo} slim={slim} reorder={reorder} />;
  return (
    <li className="list-none border-b border-border py-1.5 last:border-b-0" {...attrs}>
      {slim ? (
        <SlimRow to={nameTo ?? null} reorder={reorder}>
          {cells}
        </SlimRow>
      ) : (
        <div className={GRID}>{cells}</div>
      )}
    </li>
  );
}

/**
 * The top menu, with its sections' rails nested under it.
 *
 * A top-level entry with children HAS a rail, and one without does not — which
 * is what makes About a section and Contact not one, and it is a fact about the
 * data rather than a list of section names somewhere in the code.
 */
export function WebsiteNavTree({ tree, ...rest }: Omit<NavTreeHandlers, "repeats" | "isOpen" | "onToggle"> & { tree: readonly NavTreeEntry[] }) {
  const [open, toggle] = useOpenRows();
  const h: NavTreeHandlers = { ...rest, repeats: repeatedEntries(tree), isOpen: (id) => open.has(id), onToggle: toggle };
  // The site falls back to the navigation it shipped with when the tree is
  // empty, so this is a readout rather than a warning.
  if (!tree.length) return <p className="mt-8 text-ui-sm text-foreground-subtle">The site is showing the navigation it came with.</p>;

  return (
    // `data-nav-block` so a test can say "the top menu's own level" — with the
    // rails nested inside it, "the first list on the screen" is not a thing a
    // selector can express. No heading: the tree is the middle of the screen's
    // ONE list (WebsitePages), not a section of its own.
    <div data-nav-block="menu">
      <Level tree={tree} parentId={null} root="menu" depth={0} h={h} />
    </div>
  );
}

/**
 * Which rows are open, kept for this browser so a reload, or a page opened and
 * come back from, finds the tree as it was left. Per viewer, and a convenience:
 * storage that throws or comes back empty leaves every row shut.
 */
const OPEN_KEY = "harbour:website-pages:open";
function useOpenRows(): [ReadonlySet<string>, (id: string) => void] {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => {
    try {
      const raw = typeof window === "undefined" ? null : window.localStorage.getItem(OPEN_KEY);
      const ids: unknown = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : []);
    } catch {
      return new Set();
    }
  });
  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      try {
        window.localStorage.setItem(OPEN_KEY, JSON.stringify([...next]));
      } catch {
        // A private window: the tree still opens, it just forgets.
      }
      return next;
    });
  return [open, toggle];
}
