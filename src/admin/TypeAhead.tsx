import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

import { adminPortalRoot } from './portal-root';

// Shared type-ahead combobox for picking from a large in-memory list (authors,
// members, …) — the lists run to the hundreds, so neither a <select> nor a
// <datalist> works well. Type ≥ minChars to search label + sub, ↑/↓ to move,
// Enter to choose, Esc to dismiss; the keyboard model of docs/keyboard.md.
//
// Two modes:
// - multi-add (clearOnPick): picking clears the box ready for the next add, and
//   an optional onCreate renders a "+ Create “query”" row when nothing matches
//   exactly (e.g. article authors).
// - single-value (default): picking fills the box with the chosen label; emptying
//   the box fires onClear; closing without picking snaps the text back to the
//   current selection (e.g. event organiser).
//
// The list is in memory by default. A caller that searches the server instead
// (PersonPicker, over /api/people/lookup) passes `onQueryChange` to hear what
// was typed, `items` as the answer so far, and `total` for how many matched in
// all; `pending` keeps "No matches." back while an answer is on its way.

export type TypeAheadItem = {
  id: string;
  label: string;
  sub?: string | null;
  /**
   * 🛑 A PICTURE IS CHOSEN BY LOOKING AT IT. An image picker that lists
   * filename, dimensions and size is asking somebody to pick a photograph from
   * a spreadsheet. Callers listing files pass the Files
   * manager's own `<FileThumb>` here — a node rather than a URL, so this stays
   * a generic picker and there is still exactly one thumbnail rendering.
   *
   * Rows without one are laid out identically, so a list of members or pages is
   * unaffected.
   */
  thumb?: ReactNode;
  /** A word after the label, drawn as a tag: "Member" or "Non-member" on a
   *  person (PersonPicker). Not searched. */
  tag?: string | null;
  /** The heading this item sits under in the list, for a list in sections
   *  (a key's permissions: People, Sections, Reports). Items arrive in group
   *  order; a run of one group is drawn under its heading. Not searched. */
  group?: string;
};

const MAX_SHOWN = 8;

/** The "+ Create" row's key among the rows' ids: no item's id can be this. */
const CREATE_ROW = '\u0000create';

export function TypeAhead({
  items,
  onPick,
  placeholder,
  ariaLabel,
  inputClassName = '',
  minChars = 2,
  clearOnPick = false,
  initialValue = '',
  onCreate,
  createLabel,
  onClear,
  menuClassName = 'max-h-[280px] w-[340px]',
  suggestOnEmpty = 0,
  focusOnMount = false,
  id,
  onQueryChange,
  total,
  pending = false,
  maxShown = MAX_SHOWN,
}: {
  items: TypeAheadItem[];
  onPick: (item: TypeAheadItem) => void;
  placeholder: string;
  ariaLabel: string;
  inputClassName?: string;
  minChars?: number;
  /** Size (width + max-height) of the dropdown — override for long labels. */
  menuClassName?: string;
  /** > 0 → show this many items as suggestions on focus before typing (search
   *  still needs minChars). Off by default. */
  suggestOnEmpty?: number;
  /** true → reset to empty after a pick (multi-add); false → keep the picked label (single value). */
  clearOnPick?: boolean;
  initialValue?: string;
  /** Render a "+ Create “query”" row when no item's label matches the query exactly. */
  onCreate?: (name: string) => Promise<void> | void;
  /** The words of that row, where "Create" is not the act. With it the row is
   *  offered even when a label matches exactly: two people share a name. */
  createLabel?: (name: string) => string;
  /** Single-value mode: called when the input is emptied (selection cleared). */
  onClear?: () => void;
  /** Focus the input on mount — for a picker that appears in response to a
   *  click, where making the person click again is a wasted step. NOT called
   *  `autoFocus`: that is the DOM attribute's name, and jsx-a11y objects to it
   *  by name. Focusing a control the person just asked for is the opposite of
   *  the problem that rule exists to prevent. */
  focusOnMount?: boolean;
  /** DOM id for the input, so a caller can move focus to it. */
  id?: string;
  /** Hears the trimmed text on every change: for a caller that searches the
   *  server and hands the answer back as `items`. */
  onQueryChange?: (term: string) => void;
  /** How many match in all, when `items` holds only the first of them (a
   *  server search). Drives "…and N more, keep typing". */
  total?: number;
  /** An answer for the current text is on its way: say nothing yet rather
   *  than "No matches." about the previous one. */
  pending?: boolean;
  /** How many rows to draw at most. Eight by default; a short list known in
   *  full (a key's permissions) passes its length. */
  maxShown?: number;
}) {
  const [q, setQ] = useState(initialValue);
  const [committed, setCommitted] = useState(initialValue);
  const [open, setOpen] = useState(false);
  /**
   * 🛑 THE HIGHLIGHT IS ON A ROW'S ID, NOT ITS POSITION. The rows can change
   * under it: PersonPicker shows the last answer while the next one is on its
   * way, then swaps it in, and a name that sorts earlier pushes everyone down a
   * row. As an index, the highlight would stay on row 2 while row 2 became
   * somebody else, and Enter would make THEM the committee holder or the
   * campaign recipient.
   *
   * So once the reader moves it (↑/↓ or the mouse) it is that row's id, and it
   * follows the row. If the row leaves the list, nothing is highlighted and
   * Enter picks nobody until they move again. Until they move it, it is null:
   * the first row, whichever that is, the best match for what they typed.
   */
  const [activeKey, setActiveKey] = useState<string | null>(null);
  /** Has the reader moved the highlight with ↑/↓? See the Escape listener: it
   *  is half of what tells a menu somebody opened from one that opened itself. */
  const [moved, setMoved] = useState(false);
  const [busy, setBusy] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  /**
   * 🛑 THE MENU IS PORTALLED OUT OF THIS COMPONENT, and that is not a
   * preference. (To the ADMIN SHELL, not to <body> — see portal-root.ts: the
   * dark theme is a class on the shell, so a menu outside it came out white.)
   *
   * An `absolute` menu inside this component's own `relative` box works right up
   * until an ancestor establishes a clipping context, and the one that matters is
   * `.dialog-body { overflow-y: auto }`: the Files manager's "Move file" dialog
   * is a single input in a body about 84px tall, so a 280px menu under it would
   * be cut off with one option half-showing. The same trap is set in the folder
   * rail and any scrollable table this picker lands in, which is why the answer
   * is here rather than a taller dialog.
   *
   * Portalled means positioned by measurement: fixed coordinates taken from the
   * input, re-measured on scroll and resize, flipped above when the space below
   * cannot hold it, and capped to the space that actually exists so it scrolls
   * internally rather than running off-screen.
   *
   * 🛑 EXCEPT IN A DIALOG, where the list sits IN FLOW under the input and the
   * dialog grows to hold it. On a phone a dialog is a bottom sheet, so its
   * input is near the foot of the screen; there is no room below, and a flipped
   * list would cover the dialog's own title. Floating, it would also sit over the
   * dialog's buttons at every width. In flow it can do neither: the title is
   * above the input and the buttons are below the list, whatever the width. It
   * is not the clipping trap above: that is an `absolute` list, which a dialog
   * body does not grow for.
   */
  const [inDialog, setInDialog] = useState(false);
  // Asked of the DOM, the same question the Escape listener asks, as the box
  // mounts: before paint, so a list that opens on mount never draws once in
  // the wrong place. A ref callback because the box remounts when a
  // single-value pick is cleared.
  const setBox = useCallback((el: HTMLDivElement | null) => {
    boxRef.current = el;
    if (el) setInDialog(!!el.closest('[role="dialog"]'));
  }, []);
  const [pos, setPos] = useState<{
    left: number;
    top: number;
    width: number;
    maxWidth: number;
    maxHeight: number;
    up: boolean;
  } | null>(null);

  // Single-value mode: a committed selection renders as a PILL (chip with the
  // label + sub e.g. an email), so it reads as a validated, linked record — not
  // loose text someone typed. The × clears back to the search input.
  const selectedItem =
    !clearOnPick && committed
      ? (items.find((it) => it.label === committed) ?? { id: '', label: committed, sub: null })
      : null;
  const clearSelection = () => {
    setCommitted('');
    setQ('');
    onClear?.();
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  useEffect(() => {
    if (focusOnMount) inputRef.current?.focus();
  }, [focusOnMount]);

  const term = q.trim();
  const needle = term.toLowerCase();
  const matches =
    needle.length >= minChars
      ? items.filter((it) => `${it.label} ${it.sub ?? ''}`.toLowerCase().includes(needle))
      : [];
  // Below minChars, offer a few items as suggestions (opt-in via suggestOnEmpty).
  const showingSuggestions = suggestOnEmpty > 0 && needle.length < minChars;
  const shown = showingSuggestions ? items.slice(0, suggestOnEmpty) : matches.slice(0, maxShown);
  const overflow = Math.max(total ?? 0, matches.length) - shown.length;
  const canCreate =
    !!onCreate &&
    needle.length >= minChars &&
    // Never while an answer is on its way: Enter would take the new row before
    // the person it names had arrived.
    !pending &&
    (!!createLabel || !matches.some((it) => it.label.toLowerCase() === needle));
  const rowCount = shown.length + (canCreate ? 1 : 0);
  const rowKeys = canCreate ? [...shown.map((it) => it.id), CREATE_ROW] : shown.map((it) => it.id);
  /** The highlighted row's index; -1 when its row has left the list. */
  const active = activeKey === null ? 0 : rowKeys.indexOf(activeKey);
  const menuOpen = open && (needle.length >= minChars || showingSuggestions) && !(pending && rowCount === 0);

  const close = (didPick: boolean) => {
    setOpen(false);
    setActiveKey(null);
    setMoved(false);
    // Single-value: closing without a pick snaps the text back to the selection
    // (an emptied box means "cleared", which onChange already reported).
    if (!didPick && !clearOnPick && q.trim() !== '') setQ(committed);
  };

  // Close on a click outside the box. The menu is not INSIDE the box —
  // it is portalled to the admin shell — so a click on it is outside `boxRef`
  // and would dismiss the picker before the option's own handler ran. Both
  // roots count.
  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (boxRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      close(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  });

  const choose = async (i: number) => {
    const hit = shown[i];
    if (hit) {
      onPick(hit);
      if (clearOnPick) setQ('');
      else {
        setQ(hit.label);
        setCommitted(hit.label);
      }
    } else if (canCreate && i === shown.length && onCreate) {
      setBusy(true);
      try {
        await onCreate(term);
      } finally {
        setBusy(false);
      }
      setQ('');
    } else {
      return;
    }
    close(true);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setOpen(true);
      setMoved(true);
      setActiveKey(rowKeys[Math.min(rowCount - 1, active + 1)] ?? null);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setMoved(true);
      setActiveKey(rowKeys[Math.max(0, active - 1)] ?? null);
    } else if (e.key === 'Enter') {
      e.preventDefault(); // never submit/save from the picker
      if (open) void choose(active);
    } else if (e.key === 'Escape') {
      if (clearOnPick && q) setQ('');
      else close(false);
    }
  };

  /**
   * 🛑 ESC CLOSES THE MENU, NOT THE DIALOG BEHIND IT — AND ONLY INSIDE A DIALOG.
   *
   * `Dialog` listens for Escape on `document` in the CAPTURE phase, so it would
   * win this race outright: one Esc with the picker open would dismiss the whole
   * Move dialog when the reader meant to dismiss a dropdown. The standard
   * combobox contract is that the first Esc closes the popup and a second
   * closes its container.
   *
   * Winning it back is a matter of WHERE, not when: the capture phase runs
   * window → document → …, so a capture listener on `window` is reached before
   * one on `document` however late it was registered.
   *
   * 🛑 BUT IT MUST NOT SWALLOW ESC EVERYWHERE. Suppressing the event for every
   * ancestor breaks the rich-text internal-link picker, whose popover listens
   * for Esc by ordinary bubbling and closes along with the menu ("the
   * internal-link picker can be dismissed" asserts it). Outside a dialog
   * nothing is stealing the event, so there is nothing to win and interfering is
   * pure harm — hence the `closest('[role="dialog"]')` guard. The menu still
   * closes either way; only the suppression is scoped.
   *
   * 🛑 AND A MENU NOBODY OPENED IS NOT SOMETHING TO DISMISS. `suggestOnEmpty`
   * plus `focusOnMount` means Move to… and Add to menu… open with the list
   * already down, and Esc must not spend its first press closing a popup the
   * reader never asked for. One press leaves, WITH the focus-return: the
   * event is not suppressed, so `Dialog` gets it and puts focus back on the
   * trigger.
   *
   * "Nobody opened it" is: nothing typed, and the highlight never moved. Type a
   * search or press ↓ and the menu is the reader's again — Esc dismisses it and
   * a second press leaves, which is the combobox contract and is what somebody
   * mid-search means by Escape.
   *
   * 🛑 NOT `showingSuggestions`, which looks like the right test and is not. It
   * is false whenever `minChars` is 0 — and the Move to… / Add to menu… picker
   * is `minChars={0} suggestOnEmpty={8}`, so the very dialogs this is for would
   * take two presses.
   */
  useEffect(() => {
    if (!menuOpen) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const summoned = moved || term !== '';
      if (summoned && boxRef.current?.closest('[role="dialog"]')) {
        e.stopPropagation();
        e.preventDefault();
      }
      if (clearOnPick && q) setQ('');
      else close(false);
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  });

  /** Measure the input and decide where the menu goes. Fixed coordinates, so
   *  no clipping ancestor can reach it. */
  const place = useCallback(() => {
    const r = boxRef.current?.getBoundingClientRect();
    if (!r) return;
    const GAP = 4;
    const EDGE = 8; // never touch the viewport edge
    const below = window.innerHeight - r.bottom - GAP - EDGE;
    const above = r.top - GAP - EDGE;
    // Flip up only when below genuinely cannot hold a usable menu AND above is
    // roomier. A menu that flips for a 10px difference is worse than one that
    // scrolls, because it moves under the reader's eye between keystrokes.
    const up = below < 140 && above > below;
    setPos({
      left: r.left,
      top: up ? r.top - GAP : r.bottom + GAP,
      width: r.width,
      // 🛑 AND NEVER OFF THE RIGHT EDGE. `menuClassName` carries a fixed width
      // chosen for a desktop — 340px, opening at the input's left — and at
      // 390px that is a menu hanging over the side of the phone with its file
      // sizes unreadable. Capped to the space that
      // exists, with the input's own width as the floor so this can never make
      // the menu narrower than the box it belongs to.
      maxWidth: Math.max(r.width, window.innerWidth - r.left - EDGE),
      maxHeight: Math.max(96, Math.floor(up ? above : below)),
      up,
    });
  }, []);

  useLayoutEffect(() => {
    if (!menuOpen || inDialog) {
      setPos(null);
      return;
    }
    place();
    // `capture` so a scroll in ANY ancestor is heard — the dialog body scrolls,
    // the page behind it does not, and a bubbling listener on window misses the
    // former entirely.
    const onMove = () => place();
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => {
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
    };
  }, [menuOpen, inDialog, place, rowCount]);

  // In a dialog the list opens in flow, so it can open below the dialog body's
  // fold: the body scrolls just far enough to show it whole.
  useEffect(() => {
    if (menuOpen && inDialog) menuRef.current?.scrollIntoView({ block: 'nearest' });
  }, [menuOpen, inDialog, rowCount]);

  // 🛑 KEEP THE HIGHLIGHTED OPTION IN VIEW. The menu scrolls internally once it
  // is capped to the available space, and ArrowDown moves `active` without
  // moving the scroll — so past the fourth or fifth row the keyboard was
  // driving a selection nobody could see. `block: "nearest"` scrolls only when
  // the row is actually out of view, so it does not jump on every keystroke.
  useEffect(() => {
    if (!menuOpen) return;
    menuRef.current
      ?.querySelector<HTMLElement>(`#${CSS.escape(`${listId}-opt-${active}`)}`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [active, menuOpen, listId]);

  /** One row of the list. */
  const option = (it: TypeAheadItem, i: number) => (
    <button
      key={it.id}
      type="button"
      // Focus stays in the input (aria-activedescendant), so an option
      // is never a Tab stop, least of all inside a dialog's Tab trap.
      tabIndex={-1}
      id={`${listId}-opt-${i}`}
      role="option"
      aria-selected={i === active}
      onMouseEnter={() => setActiveKey(it.id)}
      // See the pill's clear button: an option must not blur the input
      // before its click lands.
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => void choose(i)}
      className={`flex w-full items-center gap-2.5 px-3 py-1.5 text-left ${i === active ? 'bg-accent' : 'hover:bg-hover'}`}
    >
      {/* The thumbnail keeps its size; the words take what is left.
          min-w-0 is what lets `truncate` work inside a flex row —
          without it a long filename widens the row instead of
          ellipsizing, and the menu scrolls sideways. */}
      {it.thumb && <span className="shrink-0">{it.thumb}</span>}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-ui-sm">{it.label}</span>
        {it.sub && (
          <span className="mono block truncate text-ui-xs text-foreground-subtle">
            {it.sub}
          </span>
        )}
      </span>
      {it.tag && <span className="tag shrink-0">{it.tag}</span>}
    </button>
  );
  /** The rows in runs of one group each, for the group headings. */
  const runs: { group?: string; rows: { it: TypeAheadItem; i: number }[] }[] = [];
  shown.forEach((it, i) => {
    const last = runs[runs.length - 1];
    if (last && last.group === it.group) last.rows.push({ it, i });
    else runs.push({ group: it.group, rows: [{ it, i }] });
  });

  /** The list itself, wherever it is drawn: in flow inside a dialog, portalled
   *  and fixed everywhere else (see `inDialog`). */
  const menu = (style: CSSProperties, extraClass: string) => (
    <div
      ref={menuRef}
      id={listId}
      role="listbox"
      aria-label={ariaLabel}
      style={style}
      className={`overflow-auto rounded-(--radius-lg) border border-border bg-surface py-1 ${menuClassName} ${extraClass}`}
    >
      {runs.map((run) =>
        run.group ? (
          <div key={`${run.group}-${run.rows[0]!.i}`} role="group" aria-label={run.group}>
            <p aria-hidden className="kicker px-3 pb-1 pt-2 text-foreground-subtle">
              {run.group}
            </p>
            {run.rows.map(({ it, i }) => option(it, i))}
          </div>
        ) : (
          <Fragment key={`-${run.rows[0]!.i}`}>{run.rows.map(({ it, i }) => option(it, i))}</Fragment>
        ),
      )}
      {shown.length === 0 && !canCreate && (
        <p className="px-3 py-2 text-ui-xs text-foreground-subtle">No matches.</p>
      )}
      {canCreate && (
        <button
          type="button"
          tabIndex={-1}
          id={`${listId}-opt-${shown.length}`}
          role="option"
          aria-selected={active === shown.length}
          onMouseEnter={() => setActiveKey(CREATE_ROW)}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => void choose(shown.length)}
          className={`block w-full px-3 py-1.5 text-left text-ui-sm text-primary ${
            active === shown.length ? 'bg-accent' : 'hover:bg-hover'
          }`}
        >
          {createLabel ? createLabel(term) : `+ Create “${term}”`}
        </button>
      )}
      {overflow > 0 && (
        <p className="kicker px-3 pb-1 pt-1.5">
          …and {overflow} more, keep typing
        </p>
      )}
    </div>
  );

  if (selectedItem) {
    return (
      <div className="chip self-start">
        {/* min-w-0 + flex-1 + truncate so a long label ellipsizes inside the pill
            instead of overflowing the row (the title attribute shows the full text). */}
        <span
          className="min-w-0 flex-1 truncate"
          title={`${selectedItem.label}${selectedItem.sub ? ` · ${selectedItem.sub}` : ''}`}
        >
          <span className="font-medium">{selectedItem.label}</span>
          {selectedItem.sub && (
            <span className="mono ml-1.5 text-ui-xs text-foreground-subtle">
              {selectedItem.sub}
            </span>
          )}
        </span>
        <button
          type="button"
          // preventDefault so pressing the button does not first blur the
          // input — the standard combobox mousedown guard.
          onMouseDown={(e) => e.preventDefault()}
          onClick={clearSelection}
          aria-label={`Clear ${ariaLabel}`}
          className="chip-x"
        >
          ×
        </button>
      </div>
    );
  }

  return (
    <div ref={setBox} className="relative min-w-[220px] flex-1">
      <input
        ref={inputRef}
        id={id}
        value={q}
        onChange={(e) => {
          const v = e.target.value;
          setQ(v);
          onQueryChange?.(v.trim());
          setOpen(true);
          setActiveKey(null);
          if (v === '' && !clearOnPick && onClear) {
            setCommitted('');
            onClear();
          }
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKey}
        role="combobox"
        aria-expanded={menuOpen}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={menuOpen && active >= 0 && active < rowCount ? `${listId}-opt-${active}` : undefined}
        aria-label={ariaLabel}
        disabled={busy}
        className={inputClassName}
        placeholder={placeholder}
      />
      {menuOpen &&
        inDialog &&
        // In flow, as wide as the input. `menuClassName`'s width was chosen for
        // a list floating free of any container; here the dialog is the
        // container. Its max-height still applies.
        menu({ width: '100%', maxWidth: '100%' }, 'mt-1')}
      {menuOpen &&
        !inDialog &&
        pos !== null &&
        createPortal(
          // Fixed + measured. `menuClassName` still carries the caller's WIDTH
          // (long folder paths need more than the input), while the inline
          // max-height wins over that class's own — it is the space that
          // actually exists, not a guess made at authoring time.
          //
          // z-index clears `.dialog-scrim` (z-60); this is a child of the
          // shell, which creates no stacking context of its own.
          menu(
            {
              position: 'fixed',
              left: pos.left,
              top: pos.top,
              minWidth: pos.width,
              maxWidth: pos.maxWidth,
              maxHeight: pos.maxHeight,
              transform: pos.up ? 'translateY(-100%)' : undefined,
              zIndex: 70,
            },
            'shadow-(--shadow-e2)',
          ),
          adminPortalRoot(),
        )}
    </div>
  );
}
