import { useEffect, useRef, useState, type KeyboardEvent } from "react";

// The one keyboard row-navigation behaviour shared by every admin list (People,
// Emails, Events, Journal, Donations…): ↓/↑ move a highlight, ↵ opens the
// highlighted row, Esc clears the search (or the highlight), the active row
// scrolls into view and carries aria-current. Wire it the same way everywhere,
// or the lists drift apart.
//
//   const kbd = useRowKeyboard(rows, { onEnter: (r) => navigate(r.href), query: q, setQuery: setQ });
//   <ListSearchBar … onKeyDown={kbd.onSearchKey} />
//   <a data-row ref={kbd.rowRef(i)} aria-current={kbd.isActive(i) || undefined}
//      className={`… ${kbd.isActive(i) ? ROW_HIGHLIGHT : ""}`}>
//
// `data-row` on every row, in every list that uses this: these lists render
// their search box before their rows (the data arrives from a client fetch),
// and ↓ pressed in that gap is swallowed: setHi clamps to `rows.length - 1`,
// which on an empty list is -1, and rows landing a moment later don't revive
// it. A spec driving the keyboard must therefore wait for a row rather than
// for the search box, and data-row is the one selector that means "a row of
// this list" everywhere.

/** The active-row styling — a subtle fill plus the focus ring. */
// bg-recessed, not bg-surface: the Harbour ground is --bg-surface (§64), so a
// bg-surface wash would be the row's own background and only the ring would show.
export const ROW_HIGHLIGHT = "bg-recessed ring-2 ring-inset ring-primary";

export function useRowKeyboard<T>(
  rows: T[],
  opts: {
    /** Open the highlighted row (↵). */
    onEnter: (row: T) => void;
    /** Current search text + setter — Esc clears it before clearing the highlight. */
    query?: string;
    setQuery?: (v: string) => void;
    /** A stable value (e.g. the query or a filters signal); the highlight resets when it changes. */
    resetKey?: unknown;
  },
) {
  const [hi, setHi] = useState(-1);
  const activeEl = useRef<HTMLElement | null>(null);

  // A new search / filter starts the highlight over.
  const resetKey = opts.resetKey ?? opts.query;
  useEffect(() => {
    setHi(-1);
  }, [resetKey]);

  // Keep the highlighted row visible as it moves.
  useEffect(() => {
    if (hi >= 0) activeEl.current?.scrollIntoView({ block: "nearest" });
  }, [hi]);

  const onSearchKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHi((h) => Math.min(h + 1, rows.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHi((h) => Math.max(h - 1, 0));
    } else if (e.key === "Enter") {
      const row = rows[hi];
      if (row) opts.onEnter(row);
    } else if (e.key === "Escape") {
      if (opts.query && opts.setQuery) opts.setQuery("");
      else setHi(-1);
    }
  };

  const isActive = (i: number): boolean => i === hi;
  /** Spread onto the active row to capture it for scroll-into-view (else undefined). */
  const rowRef = (i: number) =>
    i === hi
      ? (el: HTMLElement | null) => {
          // 🛑 A STACKED LIST RENDERS THE ACTIVE ROW TWICE (§91): a phone card
          // and a table row, one hidden by breakpoint rather than unmounted.
          // Both call this, so without a rule the LAST one in document order
          // wins — which below `lg` is the hidden table row, and
          // `scrollIntoView` on a `display: none` element is a silent no-op.
          // `offsetParent` is null exactly when the element or an ancestor is
          // display:none, which is what the breakpoint does, so this keeps
          // whichever copy is actually on screen and is order-independent.
          if (el && el.offsetParent === null) return;
          activeEl.current = el;
        }
      : undefined;

  return { hi, setHi, onSearchKey, isActive, rowRef };
}
