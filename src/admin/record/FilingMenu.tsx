import { useEffect, useId, useRef, useState, type ReactNode } from "react";

// FILING IS A MENU ON THE IDENTITY ROW (§136–§140).
//
// 🛑 AN ACT SITS WITH THE FACT IT CHANGES. Export, archive, log a request and
// erase all change the record's STATE, and the state is the status chip a
// couple of inches to the left of this button. Not a drawer group ("Actions",
// "Manage"): a group whose members share nothing but having no home takes
// everything that arrives next.
//
// 🛑 TWO LABELLED BUTTONS ON THE ROW, NO `⋯`. The glyph is undefined, on a
// phone and on a desktop. "Filing…" says what opens; a row of dots says there
// is more of something.
//
// 🛑 NOTHING HERE DOES ANYTHING ITSELF. Every item opens one of the existing
// confirm dialogs (EraseDialog, LogErasureRequestDialog, the archive Dialog) or
// starts the export download. The menu is a way IN to those flows, so the
// erasure cap of one (§28) and every consequence line stay in the dialogs:
// this file must never grow a confirmation of its own.
//
// The anchored menu sits on --shadow-e2, a dropdown's level (ds/space.html,
// Elevation). Below sm it is a sheet over a scrim, which is modal, so e3.

export type FilingItem = {
  key: string;
  label: string;
  /** What the act does, in one line. These are consequence statements on
   *  destructive acts, not helper text — the copy rule bans a sentence that
   *  explains a control, and permits one that states a mechanism the reader
   *  cannot see (docs/copy-style.md). "Reversible" is not visible from "Archive".
   *  The event record's Status… menu carries none: its dialogs state each
   *  consequence. */
  note?: string;
  /** Crimson, and last. Exactly one item may carry it. */
  danger?: boolean;
  /** A download rather than a dialog — Export is an `<a download>`, so it is a
   *  link in the menu and not a button pretending to be one. */
  href?: string;
  onSelect?: () => void;
};

/**
 * The Filing… button and its menu.
 *
 * The keyboard contract is MRTabChooser's, for the same reason: `role="menu"`
 * ANNOUNCES a contract, and a menu whose items are plain tab stops promises a
 * menu and hands over a list. ↓/↑ move, Home/End jump, focus follows the index,
 * Esc closes and hands focus back to the trigger, Tab closes on its way out
 * (docs/keyboard.md).
 *
 * 🛑 Below sm it is a SHEET, not a dropdown. 320px of anchored panel does not fit
 * beside a 390px identity block, and the four items need 44px targets. Same
 * component, same items, same keyboard contract — only the frame changes, so
 * there is no second list of filing acts to keep in step.
 */
export function FilingMenu({
  items,
  label = "Filing…",
  kind = "Filing",
  subject,
  triggerRef: externalTriggerRef,
  icon,
}: {
  items: FilingItem[];
  label?: string;
  /**
   * What the menu IS, for the sheet's kicker and the menu's accessible name.
   *
   * The event record's copy of this is **Status…**, not Filing
   * (ds/record.html): a member has a `filing_state` column, so Filing names a
   * schema fact, and an event has no such column. What its acts change is
   * whether it is on the site and whether it is happening, the two chips
   * beside the button; Duplicate rides with them, as Export does in Filing….
   */
  kind?: string;
  subject: string;
  /**
   * 🛑 THE CALLER NEEDS THIS REF, and the bug it prevents is invisible until you
   * use the keyboard. Every item opens a dialog, and each dialog hands focus back
   * to a `returnFocusRef` when it closes. The only sensible place for focus to
   * land is the trigger that opened the menu, which lives in here. Without it the
   * dialogs return focus to nothing and a keyboard user is dropped at the top of
   * the document.
   */
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
  /**
   * Draw the trigger as this glyph, named "<label> for <subject>" for a screen
   * reader. For a LIST's rows (Website → Pages, review of 27 Nov: "Should they be
   * in a three-dot menu?"), where one labelled button per row is a column of
   * the same word; a record's identity row keeps its words.
   */
  icon?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);
  const ownTriggerRef = useRef<HTMLButtonElement>(null);
  const triggerRef = externalTriggerRef ?? ownTriggerRef;
  const id = useId();

  const close = (returnFocus = true) => {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  };

  const openAt = (i: number) => {
    setActive(i);
    setOpen(true);
  };

  // Esc closes from anywhere inside, and focus goes back to the trigger — a
  // keyboard user must never be left tabbing the record behind an open panel.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      close();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
    // `close` is stable enough for this: it only touches refs and the setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Focus follows the active index, so the arrows are ANNOUNCED rather than
  // moving a highlight that focus never left the trigger for.
  useEffect(() => {
    if (open) menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]')[active]?.focus();
  }, [open, active]);

  const onMenuKey = (e: React.KeyboardEvent) => {
    const next: Record<string, number | undefined> = {
      ArrowDown: (active + 1) % items.length,
      ArrowUp: (active - 1 + items.length) % items.length,
      Home: 0,
      End: items.length - 1,
    };
    const i = next[e.key];
    if (i !== undefined) {
      e.preventDefault();
      setActive(i);
      return;
    }
    // Every item but the active one is tabIndex -1, so without this Tab leaves
    // the panel hanging open behind whatever focus moved to.
    if (e.key === "Tab") close(false);
  };

  const row = (it: FilingItem, i: number): ReactNode => {
    const cls = `block w-full cursor-pointer px-3.5 py-2.5 text-left hover:bg-hover focus-visible:bg-hover focus:outline-none ${
      i ? "border-t border-border" : ""
    } ${it.danger ? "text-danger" : "text-foreground"}`;
    const body = (
      <>
        <span className="block text-ui-sm">{it.label}</span>
        {it.note && <span className="mt-0.5 block text-ui-xs text-foreground-subtle">{it.note}</span>}
      </>
    );
    const shared = {
      role: "menuitem" as const,
      tabIndex: i === active ? 0 : -1,
      className: `${cls} min-h-11 pointer-fine:min-h-0`,
    };
    return it.href ? (
      <a
        key={it.key}
        {...shared}
        href={it.href}
        download
        className={`${shared.className} no-underline`}
        onClick={() => close(false)}
      >
        {body}
      </a>
    ) : (
      <button
        key={it.key}
        {...shared}
        type="button"
        onClick={() => {
          // Close BEFORE the dialog opens: the dialog takes focus and sets its
          // own return-focus ref, so leaving the menu mounted would put a second
          // focus trap behind it.
          close(false);
          it.onSelect?.();
        }}
      >
        {body}
      </button>
    );
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={
          icon
            ? "inline-flex items-center justify-center rounded min-h-11 min-w-11 pointer-fine:min-h-7 pointer-fine:min-w-7 text-foreground-subtle hover:bg-hover hover:text-foreground aria-expanded:bg-hover aria-expanded:text-foreground"
            : "btn btn-ghost btn-sm"
        }
        aria-label={icon ? `${label} for ${subject}` : undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? `record-menu-${id}` : undefined}
        onClick={() => (open ? close() : openAt(0))}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            openAt(0);
          }
          // ↑ opens on the LAST item, which on this menu is Erase. That is the
          // standard menu-button behaviour and it is safe here because opening
          // is not choosing: the item still has to be activated, and it opens a
          // confirm dialog when it is.
          if (e.key === "ArrowUp" && !open) {
            e.preventDefault();
            openAt(items.length - 1);
          }
        }}
      >
        {icon ?? label}
      </button>

      {open && (
        <>
          {/* Tapping away closes it. A real button, so it is not a div carrying
              handlers the keyboard cannot reach. Below sm it is also the sheet's
              scrim, so it carries the wash there and nothing above it. */}
          <button
            type="button"
            aria-hidden
            tabIndex={-1}
            className="fixed inset-0 z-40 cursor-default bg-black/40 sm:bg-transparent"
            onClick={() => close()}
          />
          <div className="fixed inset-x-0 bottom-0 z-50 rounded-t-(--radius-lg) border-t border-border bg-surface sm:absolute sm:inset-x-auto sm:bottom-auto sm:right-0 sm:top-[calc(100%+6px)] sm:w-80 sm:rounded-(--radius-lg) sm:border shadow-(--shadow-e3) sm:shadow-(--shadow-e2)">
            {/* The sheet says whose record it is; the anchored menu does not need
                to, because it is six pixels under the button on the row with the
                name. Below sm the panel covers that row. */}
            <div className="px-3.5 pb-1.5 pt-3.5 sm:hidden">
              <span className="kicker">{kind} · {subject}</span>
            </div>
            <div
              ref={menuRef}
              id={`record-menu-${id}`}
              role="menu"
              aria-label={`${kind} · ${subject}`}
              tabIndex={-1}
              onKeyDown={onMenuKey}
            >
              {items.map(row)}
            </div>
            {/* Outside the menu element: a menu holds only its items. */}
            <div className="p-3 sm:hidden">
              <button type="button" className="btn btn-ghost w-full justify-center" onClick={() => close()}>
                Cancel
              </button>
            </div>
          </div>
        </>
      )}
    </>
  );
}
