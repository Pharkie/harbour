import { Extension } from "@tiptap/core";
import { PluginKey } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";
import Suggestion from "@tiptap/suggestion";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { INSERT_MENU_LABEL, escapeNodeSelection, groupId, matchInserts, type InsertItem } from "./page-inserts";
import { adminPortalRoot } from "./portal-root";

/**
 * TYPE `/` AND THE BLOCK LIST OPENS AT THE CARET.
 *
 * 🛑 THE PROBLEM IT SOLVES IS THE ROUND TRIP, NOT THE CLICK COUNT. On a page of
 * thousands of words, placing something two thirds down should not mean
 * scrolling down to put the caret, back up to press a button, and down again
 * to see what happened. The sticky toolbar keeps the buttons in reach; this
 * keeps the LIST where the eye already is. They answer different halves of it.
 *
 * The blocks are `page-inserts.ts` — the same list, under the same names, as
 * the toolbar's "Insert block" menu. There is no second catalogue.
 *
 * Keyboard-first (docs/keyboard.md): ↑/↓ move, Enter inserts, Esc closes. Focus
 * never leaves the editor, so this is the editor-as-combobox pattern rather
 * than a `role="menu"` with a roving tabindex — the ProseMirror element carries
 * `aria-expanded`/`aria-activedescendant` while the panel is up, and the panel
 * is a `role="listbox"`, which is what the toolbar's own type-ahead does.
 */

export type SlashEvent = {
  query: string;
  /** Where the caret is, in viewport coordinates, for positioning the panel. */
  rect: DOMRect | null;
  /** Replace the typed `/query` with the block. */
  run: (item: InsertItem) => void;
};

const slashKey = new PluginKey("slashInsert");

export type SlashOptions = {
  onEvent: (e: SlashEvent | null) => void;
  /** The panel owns the highlight, so it owns the keys that move it. Returns
   *  true when it consumed the key — false lets ProseMirror have it, which is
   *  what makes Enter still be Enter when nothing is showing. */
  onKeyDown: (event: KeyboardEvent) => boolean;
};

/**
 * 🛑 NOT IN `EDITOR_EXTENSIONS`, deliberately. That array is the SCHEMA — a
 * test runs it to prove what a page can hold — and this adds no node and no
 * mark, only a plugin and a panel. It is added per-editor in RichText, where
 * the React callbacks it needs exist.
 */
export const SlashInsert = Extension.create<SlashOptions>({
  name: "slashInsert",
  addOptions: () => ({ onEvent: () => {}, onKeyDown: () => false }),
  addProseMirrorPlugins() {
    const { onEvent, onKeyDown } = this.options;
    const editor = this.editor;
    return [
      Suggestion<InsertItem, InsertItem>({
        editor,
        pluginKey: slashKey,
        char: "/",
        // Default, stated because it is the whole trigger rule: a `/` only
        // counts at the start of a block or after a space. So an address typed
        // as `/about/history` opens nothing after the first one, and the
        // slashes inside a URL are just slashes.
        allowedPrefixes: [" "],
        // A block name is one or two words; allowing spaces would keep the
        // panel open across a whole sentence that merely began with a slash.
        allowSpaces: false,
        // Unstyled on purpose. It marks the `/query` for ProseMirror's own
        // bookkeeping and as a positioning anchor; highlighting the text people
        // are mid-way through typing is noise.
        decorationClass: "slash-query",
        /**
         * 🛑 NOT INSIDE CODE. `codeBlock` is off in this schema and the `code`
         * mark is on (/privacy uses it for two hostnames) — in either, a `/` is
         * a character somebody means literally, and a block cannot be placed
         * there anyway.
         */
        allow: ({ state, range }) => {
          const $from = state.doc.resolve(range.from);
          if ($from.parent.type.spec.code) return false;
          const code = state.schema.marks.code;
          return !(code && state.doc.rangeHasMark(range.from, Math.max(range.to, range.from + 1), code));
        },
        // The list the panel shows is computed from the query in React, where
        // the group headings are. This only has to say whether there is
        // anything at all — an empty result closes the panel, which is how
        // somebody who genuinely wanted a slash gets rid of it: keep typing.
        items: ({ query }) => matchInserts(query).flatMap((g) => g.items),
        command: ({ editor: e, range, props }) => {
          // The typed `/query` goes first, so the block lands where the caret
          // was rather than after a stray slash.
          e.chain().focus().deleteRange(range).run();
          // Belt and braces: deleteRange leaves a caret, but escapeNodeSelection
          // is what stops an insert ever overwriting a selected node, and this
          // is an insert (see page-inserts.ts).
          escapeNodeSelection(e);
          props.insert(e);
        },
        render: () => ({
          onStart: (props) => onEvent({ query: props.query, rect: props.clientRect?.() ?? null, run: props.command }),
          onUpdate: (props) => onEvent({ query: props.query, rect: props.clientRect?.() ?? null, run: props.command }),
          onExit: () => onEvent(null),
          onKeyDown: ({ event }) => onKeyDown(event),
        }),
      }),
    ];
  },
});

/** Where the panel goes. Fixed coordinates measured from the caret, flipped
 *  above when the space below cannot hold it and capped to the space that
 *  actually exists — the same contract as TypeAhead's portalled menu, and for
 *  the same reason: the editor frame is inside a scrolling admin page. */
function usePlacement(rect: DOMRect | null, rows: number) {
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight: number; up: boolean } | null>(null);
  const place = useCallback(() => {
    if (!rect) return setPos(null);
    const GAP = 6;
    const EDGE = 8;
    const below = window.innerHeight - rect.bottom - GAP - EDGE;
    const above = rect.top - GAP - EDGE;
    const up = below < 160 && above > below;
    setPos({
      // Never off the right edge: the panel is 17rem wide.
      left: Math.min(rect.left, window.innerWidth - 288),
      top: up ? rect.top - GAP : rect.bottom + GAP,
      maxHeight: Math.max(120, Math.floor(up ? above : below)),
      up,
    });
  }, [rect]);
  useLayoutEffect(() => {
    place();
    const onMove = () => place();
    // Capture, so a scroll in any ancestor is heard, not just the window's.
    window.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    return () => {
      window.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
    };
  }, [place, rows]);
  return pos;
}

export function SlashPanel({
  event,
  editor,
  registerKeys,
}: {
  event: SlashEvent | null;
  editor: Editor;
  /** The extension asks the panel about a key; the panel answers through here. */
  registerKeys: (handler: (e: KeyboardEvent) => boolean) => void;
}) {
  const [active, setActive] = useState(0);
  /**
   * 🛑 THE HIGHLIGHT IS ALSO KEPT IN A REF, and that is not belt-and-braces.
   * ProseMirror asks about a key SYNCHRONOUSLY, mid-keypress; React state
   * settles a render later. So `↓` then `Enter` pressed inside one frame would
   * read the highlight as it was BEFORE the arrow and insert the row above the
   * one shown. The ref moves with the key; the state moves the paint.
   */
  const activeRef = useRef(0);
  const listId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const groups = event ? matchInserts(event.query) : [];
  const items = groups.flatMap((g) => g.items);
  const open = !!event && items.length > 0;
  const pos = usePlacement(open ? event.rect : null, items.length);

  // A new query is a new list, so the highlight goes back to the top —
  // otherwise `/b` highlights the fourth row and `/bu` still claims to.
  useEffect(() => {
    activeRef.current = 0;
    setActive(0);
  }, [event?.query]);

  /**
   * 🛑 RETURNING FALSE MATTERS AS MUCH AS RETURNING TRUE. When nothing is
   * showing, Enter must still be Enter and Escape must still reach whatever is
   * listening behind — the panel only owns these keys while it is on screen.
   */
  useEffect(() => {
    const moveTo = (i: number) => {
      activeRef.current = i;
      setActive(i);
    };
    registerKeys((e: KeyboardEvent) => {
      if (!open) return false;
      if (e.key === "ArrowDown") {
        moveTo((activeRef.current + 1) % items.length);
        return true;
      }
      if (e.key === "ArrowUp") {
        moveTo((activeRef.current - 1 + items.length) % items.length);
        return true;
      }
      if (e.key === "Home") {
        moveTo(0);
        return true;
      }
      if (e.key === "End") {
        moveTo(items.length - 1);
        return true;
      }
      if (e.key === "Enter") {
        const hit = items[activeRef.current];
        if (hit) event?.run(hit);
        return true;
      }
      // 🛑 ESCAPE IS NOT HANDLED HERE, and must not be. The Suggestion plugin
      // intercepts it before this runs: it dismisses the panel, remembers that
      // THIS slash was dismissed so it does not reopen as you keep typing, and
      // returns true so the key never reaches whatever is listening behind.
      // That is exactly the wanted behaviour, and it is also how somebody who
      // meant a literal slash gets rid of the panel in one key.
      return false;
    });
  }, [registerKeys, open, items, event]);

  // The editor is the combobox while the panel is up: focus never leaves it, so
  // this is where `aria-expanded` and the active row have to be said. Written
  // straight onto the ProseMirror element because that element belongs to
  // ProseMirror, not to React.
  useEffect(() => {
    const dom = editor.view.dom;
    if (open) {
      dom.setAttribute("aria-expanded", "true");
      dom.setAttribute("aria-controls", listId);
      dom.setAttribute("aria-activedescendant", `${listId}-opt-${active}`);
    } else {
      dom.removeAttribute("aria-expanded");
      dom.removeAttribute("aria-controls");
      dom.removeAttribute("aria-activedescendant");
    }
    return () => {
      dom.removeAttribute("aria-expanded");
      dom.removeAttribute("aria-controls");
      dom.removeAttribute("aria-activedescendant");
    };
  }, [open, active, listId, editor]);

  // 🛑 KEEP THE HIGHLIGHTED ROW IN VIEW — the same fix TypeAhead has (#169).
  // The panel scrolls internally once it is capped to the space available, and
  // ↓ moves the highlight without moving the scroll, so past the fifth row the
  // keyboard would drive a selection nobody could see.
  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLElement>(`#${CSS.escape(`${listId}-opt-${active}`)}`)?.scrollIntoView({ block: "nearest" });
  }, [active, open, listId]);

  if (!open || !pos) return null;

  return createPortal(
    <div
      ref={menuRef}
      id={listId}
      role="listbox"
      aria-label={INSERT_MENU_LABEL}
      style={{
        position: "fixed",
        left: pos.left,
        top: pos.top,
        maxHeight: pos.maxHeight,
        transform: pos.up ? "translateY(-100%)" : undefined,
        // Clears the sticky toolbar (z-10) and the dialog scrim, the same
        // ceiling TypeAhead's portal uses.
        zIndex: 70,
      }}
      className="w-72 overflow-auto rounded-(--radius-lg) border border-border bg-surface py-1 shadow-(--shadow-e2)"
    >
      {/* Named, because a panel that appears under the caret with no heading is
          a mystery for the half-second before the labels are read — and the
          name is the toolbar's, so the two doors are visibly one thing. */}
      <p className="kicker px-3 pb-1 pt-1.5">{INSERT_MENU_LABEL}</p>
      {groups.map((group) => (
        <div key={group.label} role="group" aria-labelledby={`${listId}-${groupId(group.label)}`} className="flex flex-col">
          {/* Slugged: an aria-labelledby that cannot resolve is an unnamed
              group, and "Lists and facts" is not a valid HTML id. */}
          <span id={`${listId}-${groupId(group.label)}`} className="px-3 pb-0.5 pt-2 text-ui-xs uppercase tracking-wide text-foreground-subtle">
            {group.label}
          </span>
          {group.items.map((item) => {
            const i = items.indexOf(item);
            return (
              <button
                key={item.label}
                type="button"
                id={`${listId}-opt-${i}`}
                role="option"
                aria-selected={i === active}
                tabIndex={-1}
                onMouseEnter={() => {
                  activeRef.current = i;
                  setActive(i);
                }}
                // The caret is in the editor; a mousedown here would blur it
                // before the click landed, and the range to replace would be
                // gone. Same guard as TypeAhead's options.
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => event?.run(item)}
                className={`block w-full px-3 py-1.5 text-left text-ui-sm ${i === active ? "bg-accent" : "hover:bg-hover"}`}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      ))}
    </div>,
    // Not <body>: the dark theme is a class on the admin shell (portal-root.ts).
    adminPortalRoot(),
  );
}
