import { createElement, useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { GripVertical } from "./icons";
import { adminPortalRoot } from "./portal-root";

/**
 * THE ONE REORDERABLE LIST. Every admin screen where the order is the point —
 * the top menu, the membership tiers, an issue's table of contents, the
 * institutions, a campaign's blocks — draws its rows through
 * this, so a grip means the same thing everywhere.
 *
 * 🛑 THREE WAYS TO MOVE A ROW, AND ALL THREE ARE THE FEATURE.
 *
 * 1. **Drag the grip**, the standard interface for putting things in order.
 * 2. **The keyboard**, on the same grip: Space or Enter picks the row up, ↑/↓
 *    move it, Space or Enter drops it, Esc puts it back. Harbour is
 *    keyboard-first (docs/keyboard.md) and a pointer-only reorder would be the
 *    one control on the screen a keyboard cannot reach.
 * 3. **The ↑/↓ buttons**, wherever the screen's "Order" column is.
 *
 * 🛑 "WITHOUT JAVASCRIPT" HERE MEANS THE KEYBOARD AND THE BUTTONS, NOT A FORM
 * POST. This is the admin island: it is React, mounted client-side, and with
 * scripting off there is no screen at all — so there is nothing for a `<form>`
 * fallback to fall back to. What the arrows are actually the fallback FOR is a
 * pointer that cannot drag (a trackpad someone finds hard, a screen reader's
 * virtual cursor, a touch device mid-scroll) and for anyone who simply prefers
 * to press a button. That is why they stay beside the grip.
 *
 * 🛑 NO INSTRUCTION ON SCREEN. docs/copy-style.md bans a note under a control,
 * and "drag to reorder" is the archetype of one. The grip's accessible name
 * ("Reorder Journal") and the screen-reader instructions below carry it; six
 * dots is the convention every other product uses, and a convention needs no
 * caption.
 *
 * 🛑 THE WHOLE ORDER GOES TO THE SERVER, ONCE PER DROP — `onReorder` receives
 * the complete list in its new order, never a pair of positions. Two crossing
 * "move up" requests leave two rows sharing a number; `services/membership-tiers.ts`
 * sets out why, and `site-nav.ts` works the same way.
 *
 * ## Shape
 *
 * The component renders THE ROWS ONLY — no container. The caller keeps its own
 * `<tbody>`, grid or `<ul>`, and can still put an empty-state row or a header
 * inside it. That is what lets one component serve a `<table>` on Top menu, a
 * grid of `<div>`s on Membership tiers and a section list in the journal.
 */

/** Move one item, returning a new array. The whole of the reorder maths. */
export function reorder<T>(items: readonly T[], from: number, to: number): T[] {
  const next = [...items];
  if (from < 0 || from >= next.length || to < 0 || to >= next.length || from === to) return next;
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

/**
 * Which GAP the pointer is over: 0 = above the first row, `n` = below the last.
 * `midpoints` are document-relative row centres, measured once when the drag
 * starts — document-relative rather than viewport-relative so that scrolling
 * mid-drag does not silently move every boundary.
 */
export function dropBoundary(midpoints: readonly number[], y: number): number {
  let n = 0;
  while (n < midpoints.length && y > midpoints[n]!) n += 1;
  return n;
}

/**
 * Where the row ends up. A boundary BELOW the row it came from closes up by one
 * as the row leaves, so boundary 4 with the row taken from 2 lands at 3.
 */
export function landingIndex(from: number, boundary: number): number {
  return boundary > from ? boundary - 1 : boundary;
}

/** The row's own controls. Place them; the component owns what they do. */
export interface ReorderControls {
  /** The grip. Goes at the row's leading edge — that is where every other
   *  product puts one, and a convention is free. */
  grip: ReactNode;
  /** The ↑/↓ pair, for wherever the screen's "Order" column already is. */
  arrows: ReactNode;
  /** The same moves as the arrows, for a screen that offers them in a row's
   *  menu where the Order column has gone (Website → Pages below `lg`): each
   *  null at its end, and the whole null where the row cannot move. The
   *  keyboard lands on the row's grip afterwards. */
  step: { up: (() => void) | null; down: (() => void) | null } | null;
  /** Position in the list as drawn, 0-based. */
  index: number;
  /** This row is being dragged, or is held by the keyboard. */
  moving: boolean;
}

interface Props<T> {
  items: readonly T[];
  /** Stable identity. Survives the reorder; a row's index does not. */
  keyOf: (item: T) => string;
  /** What to call the row out loud — the grip's accessible name and every
   *  announcement are built from it. */
  nameOf: (item: T) => string;
  /**
   * The complete list, in its new order. Return the save's promise and the
   * component holds the new order on screen until it settles, then defers to
   * whatever the parent ended up with — so a rejected save snaps the row back
   * instead of leaving the screen telling a lie.
   */
  onReorder: (next: T[]) => void | Promise<unknown>;
  /** The element each row is. `tr` inside a `<table>`, `div` inside a grid. */
  rowAs?: "div" | "tr" | "li";
  rowClassName?: string | ((item: T, index: number) => string);
  /** Extra attributes per row — `data-tier-row`, an id, and the like. */
  rowAttrs?: (item: T, index: number) => Record<string, string | undefined>;
  /**
   * A row that cannot be picked up — an archived membership tier, say, which is
   * read-only. It gets no grip and no arrows, but it is still a row a moving one
   * can pass, so the order stays what the screen shows. Default: everything moves.
   */
  movable?: (item: T) => boolean;
  /**
   * The whole list is read-only — nobody may reorder it at all.
   *
   * 🛑 NOT "A SAVE IS IN FLIGHT". A `saving` flag passed here costs both halves
   * of a keyboard move: the grip under the finger becomes `disabled` for the
   * length of the round trip, so the browser drops focus to `<body>` after every
   * drop (a keyboard user is back at the top of the page with nothing on screen
   * to say so), and the second of two quick ↑ presses lands on a greyed button
   * and is thrown away. Waiting for the server is this component's business — it
   * queues the saves and holds the order it is showing until they drain — so a
   * caller that means "saving" should pass nothing.
   */
  disabled?: boolean;
  children: (item: T, controls: ReorderControls) => ReactNode;
}

const domSafe = (key: string): string => key.replace(/[^a-zA-Z0-9-]/g, "_");

export function ReorderableList<T>({
  items,
  keyOf,
  nameOf,
  onReorder,
  rowAs = "div",
  rowClassName,
  rowAttrs,
  movable,
  disabled = false,
  children,
}: Props<T>) {
  const uid = useId().replace(/:/g, "");
  const howToId = `${uid}-how`;

  // Every control this component draws is addressable, because focus has to be
  // put back on one after a save and the row it belongs to may have moved.
  const gripDomId = (key: string): string => `${uid}-grip-${domSafe(key)}`;
  const arrowDomId = (key: string, dir: -1 | 1): string => `${uid}-${dir === -1 ? "up" : "down"}-${domSafe(key)}`;

  /** A local override of the order, by key. Non-null while a row is held or
   *  dragged, and while a save is in flight. */
  const [order, setOrder] = useState<string[] | null>(null);
  const [held, setHeld] = useState<{ key: string; from: number } | null>(null);
  const [drag, setDrag] = useState<{ key: string; from: number; midpoints: number[]; boundary: number } | null>(null);
  const [said, setSaid] = useState("");
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  /**
   * How many saves are in flight or waiting behind one.
   *
   * 🛑 A COUNTER, NOT A BOOLEAN, and the provisional order lives until it hits
   * zero. Somebody walking a row to the top of a five-row list presses ↑ four
   * times in about a second; with a boolean the FIRST answer to come back would
   * clear the order on screen and the row would snap back past the three presses
   * not yet sent.
   */
  const inFlight = useRef(0);
  const [saving, setSaving] = useState(false);
  /**
   * One save at a time, IN A QUEUE — never "drop it if one is in flight".
   *
   * Each of these sends the WHOLE order, so two overlapping requests mean the
   * slower answer overwrites the newer one. A chain keeps every act and leaves
   * the last one last. (`WebsiteMenu` argues the same case for its own writes;
   * this is the half every adopter needs.)
   */
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  /** The control the last move was made with, to put focus back on after it. */
  const lastControl = useRef<string | null>(null);

  const rowEls = useRef(new Map<string, HTMLElement>());

  const byKey = new Map(items.map((it) => [keyOf(it), it] as const));

  // The parent has spoken: its order wins again. Not while a row is in the air
  // — a keyboard pick-up is a conversation, and an unrelated re-render must not
  // drop what the person is holding.
  //
  // 🛑 KEYED ON THE ORDER, NOT ON THE ARRAY. `items` is idiomatically computed
  // inline at the call site — `g.entries.map((e) => e.entry)` on the journal
  // issue, and every list that filters or groups — which is a new array every
  // render. Depending on its identity would throw the provisional order away on
  // the next render of anything at all, so a drag would revert before its save
  // could answer, on exactly the screens that compute their rows.
  //
  // 🛑 A SAVE IN FLIGHT COUNTS AS "IN THE AIR" TOO. Without `saving` in here the
  // effect would fire the moment a drag or a hold ENDED — `busy` going true →
  // false is itself a dependency change — and throw the provisional order away
  // before the request it had just started could answer.
  //
  // 🛑 AND THE SEPARATOR IS SPELT `\u0000`, NOT TYPED. A raw NUL byte makes git
  // treat this file as binary, so every diff of it is one unreadable "Bin" line.
  const parentOrder = [...byKey.keys()].join("\u0000");
  //
  // 🛑 `inHand` GUARDS INPUT; `busy` GUARDS THE ORDER ON SCREEN. They are not the
  // same question. A row already in somebody's hand must refuse a second pick-up
  // — but a save in flight must NOT, or the second of two quick moves is thrown
  // away.
  const inHand = held !== null || drag !== null;
  const busy = inHand || saving;
  useEffect(() => {
    if (!busy) setOrder(null);
  }, [parentOrder, busy]);

  const shown: T[] = order ? order.flatMap((k) => (byKey.has(k) ? [byKey.get(k)!] : [])) : [...items];
  const keys = shown.map(keyOf);
  const n = shown.length;

  const announce = useCallback((line: string) => setSaid(line), []);

  /**
   * Put the keyboard back where the move was made from.
   *
   * 🛑 ONLY IF IT WENT NOWHERE. A save takes a round trip, and in that time
   * somebody may well have tabbed on or opened something — stealing focus back
   * off them would be worse than leaving it dropped. `<body>` (or a node the
   * re-render has thrown away) is the signal that the browser dropped it.
   */
  const restoreFocus = useCallback(() => {
    const id = lastControl.current;
    if (!id) return;
    lastControl.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    // After paint: the row has just moved and the buttons do not have their new
    // disabled state until React has rendered.
    requestAnimationFrame(() => document.getElementById(id)?.focus());
  }, []);

  const commit = useCallback(
    (nextKeys: string[], focusId?: string) => {
      setOrder(nextKeys);
      if (focusId) lastControl.current = focusId;
      const rows = nextKeys.flatMap((k) => (byKey.has(k) ? [byKey.get(k)!] : []));
      inFlight.current += 1;
      setSaving(true);
      // 🛑 CHAINED, NOT FIRED. The whole order goes every time, so two in flight
      // means the slower answer wins; and the chain must never carry a rejection
      // or one refused save would stop every save after it.
      const done = queue.current.then(() => onReorder(rows));
      queue.current = done.catch(() => undefined);
      void queue.current.finally(() => {
        inFlight.current -= 1;
        if (inFlight.current > 0) return;
        setSaving(false);
        setOrder(null);
        restoreFocus();
      });
    },
    // `byKey` is rebuilt every render from `items`; depending on `items` is the
    // honest dependency and keeps the identity stable across a no-op render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [items, onReorder, restoreFocus],
  );

  const place = (name: string, at: number): string => `${name} moved to position ${at + 1} of ${n}.`;

  // ── Pointer ────────────────────────────────────────────────────────────────

  const startDrag = (e: React.PointerEvent<HTMLButtonElement>, key: string, from: number) => {
    if (disabled || e.button !== 0 || inHand) return;
    // Stops the browser turning the press into a text selection or a scroll.
    e.preventDefault();
    const midpoints = keys.map((k) => {
      const el = rowEls.current.get(k);
      if (!el) return Number.POSITIVE_INFINITY;
      const r = el.getBoundingClientRect();
      return r.top + window.scrollY + r.height / 2;
    });
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ key, from, midpoints, boundary: from });
    announce(`${nameOf(shown[from]!)} picked up. Position ${from + 1} of ${n}.`);
  };

  const moveDrag = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!drag) return;
    // Functional, and it is not ceremony here: pointermove fires faster than
    // React commits, so `drag` in this closure can be a frame behind the drag
    // that is actually running (tests/unit/functional-state-updates.test.ts).
    const y = e.pageY;
    setDrag((d) => {
      if (!d) return d;
      const boundary = dropBoundary(d.midpoints, y);
      return boundary === d.boundary ? d : { ...d, boundary };
    });
  };

  const endDrag = (e: React.PointerEvent<HTMLButtonElement>, cancel = false) => {
    if (!drag) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    const { from, boundary } = drag;
    const to = landingIndex(from, boundary);
    const name = nameOf(shown[from]!);
    setDrag(null);
    if (cancel || to === from) {
      announce(`${name} stayed at position ${from + 1} of ${n}.`);
      return;
    }
    commit(reorder(keys, from, to), gripDomId(drag.key));
    announce(place(name, to));
  };

  // ── Keyboard ───────────────────────────────────────────────────────────────

  const onGripKey = (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (disabled) return;
    const name = nameOf(shown[index]!);

    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      if (!held) {
        setHeld({ key: keys[index]!, from: index });
        setOrder(keys);
        announce(`${name} picked up. Position ${index + 1} of ${n}. Use the up and down arrows to move it.`);
        return;
      }
      setHeld(null);
      if (index === held.from) {
        setOrder(null);
        announce(`${name} stayed at position ${index + 1} of ${n}.`);
        return;
      }
      // 🛑 THE GRIP IT WAS DROPPED WITH, so the keyboard is still on the row
      // when the save comes back.
      commit(keys, gripDomId(held.key));
      announce(`${name} dropped at position ${index + 1} of ${n}.`);
      return;
    }

    if (held && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      const to = index + (e.key === "ArrowUp" ? -1 : 1);
      if (to < 0 || to >= n) return;
      setOrder(reorder(keys, index, to));
      announce(place(name, to));
      return;
    }

    if (held && e.key === "Escape") {
      e.preventDefault();
      const from = held.from;
      setHeld(null);
      setOrder(null);
      announce(`Move cancelled. ${name} is back at position ${from + 1} of ${n}.`);
    }
  };

  /**
   * 🛑 ESC PUTS THE ROW BACK, AND INSIDE A DIALOG IT MUST NOT CLOSE THE DIALOG.
   *
   * `Dialog` listens for Escape on `document` in the CAPTURE phase, so it hears
   * the key before the grip does, and an Esc meant to cancel a move would close
   * the whole dialog, draft and all. The answer is TypeAhead's (see its Escape
   * listener): a capture listener on `window` is reached before one on
   * `document`, so while a row is held inside a dialog this one cancels the move
   * and stops the event there. Outside a dialog nothing competes and the grip's
   * own handler does it.
   */
  useEffect(() => {
    if (!held) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (!document.getElementById(gripDomId(held.key))?.closest('[role="dialog"]')) return;
      e.stopPropagation();
      e.preventDefault();
      const item = byKey.get(held.key);
      setHeld(null);
      setOrder(null);
      if (item) announce(`Move cancelled. ${nameOf(item)} is back at position ${held.from + 1} of ${n}.`);
    };
    window.addEventListener("keydown", onEsc, true);
    return () => window.removeEventListener("keydown", onEsc, true);
    // `byKey`, `nameOf` and `n` are read at the moment of the key, from the
    // render that is holding the row; re-subscribing on each is noise.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [held]);

  // Letting go of a held row by tabbing away would otherwise leave it committed
  // to nothing, in the air, on a screen nobody is looking at any more.
  const onGripBlur = (index: number) => {
    if (!held) return;
    const name = nameOf(shown[index]!);
    const from = held.from;
    setHeld(null);
    setOrder(null);
    announce(`Move cancelled. ${name} is back at position ${from + 1} of ${n}.`);
  };

  // ── Arrows ─────────────────────────────────────────────────────────────────

  const arrowMove = (index: number, dir: -1 | 1) => {
    const to = index + dir;
    if (to < 0 || to >= n) return;
    const key = keys[index]!;
    const name = nameOf(shown[index]!);

    // 🛑 KEEP THE KEYBOARD ON THE ROW IT JUST MOVED. The row element is keyed,
    // so React moves the DOM node and focus rides along — until the row reaches
    // an end, where the button under the finger becomes `disabled` and the
    // browser drops focus to <body>. Pressing ↑ four times then lands you
    // nowhere, with nothing on screen to say why. So at an end, hand focus to
    // the arrow that still works; after paint, because the buttons do not have
    // their new disabled state until React has rendered.
    //
    // It is HERE rather than hand-written in each screen, where the same trap
    // would wait in every one of them.
    //
    // 🛑 IT IS ALSO WHERE THE SAVE PUTS FOCUS BACK. The hand-off below happens on
    // the next frame; the save answers several frames later and re-renders the
    // whole list, so the arrow chosen here is handed to `commit` as well and
    // `restoreFocus` puts the keyboard on it again if the browser has dropped it
    // in the meantime.
    const atEnd = to === 0 || to === n - 1;
    const focusDir: -1 | 1 = atEnd ? (to === 0 ? 1 : -1) : dir;
    const focusId = arrowDomId(key, focusDir);
    commit(reorder(keys, index, to), focusId);
    announce(place(name, to));
    requestAnimationFrame(() => document.getElementById(focusId)?.focus());
  };

  /** A move from a row's menu: the arrows' move, with the keyboard handed to
   *  the row's grip, as the menu's own trigger may not exist at its new place. */
  const menuMove = (index: number, dir: -1 | 1) => {
    const to = index + dir;
    if (to < 0 || to >= n) return;
    const key = keys[index]!;
    commit(reorder(keys, index, to), gripDomId(key));
    announce(place(nameOf(shown[index]!), to));
    requestAnimationFrame(() => document.getElementById(gripDomId(key))?.focus());
  };

  const rows = shown.map((item, i) => {
    const key = keys[i]!;
    const name = nameOf(item);
    const moving = drag?.key === key || held?.key === key;
    const dropAbove = drag !== null && drag.boundary === i && i !== drag.from && i !== drag.from + 1;
    const dropBelow = drag !== null && drag.boundary === n && i === n - 1 && drag.from !== n - 1;

    const canMove = movable ? movable(item) : true;

    const controls: ReorderControls = {
      step: !canMove || n === 1 || disabled ? null : { up: i > 0 ? () => menuMove(i, -1) : null, down: i < n - 1 ? () => menuMove(i, 1) : null },
      index: i,
      moving,
      grip: !canMove ? null : (
        <button
          type="button"
          id={gripDomId(key)}
          // A drag has no other name it could have; the row's own name is what
          // tells one grip from the next in a list of seven identical ones.
          aria-label={`Reorder ${name}`}
          aria-describedby={howToId}
          aria-pressed={held?.key === key}
          disabled={disabled}
          // 44px with a finger, 24px with a mouse (§61): a 14px glyph alone is
          // too small to aim at, which is what a narrow desktop window showed.
          className="inline-flex items-center justify-center min-h-11 pointer-fine:min-h-6 min-w-11 pointer-fine:min-w-6 cursor-grab touch-none rounded px-1 py-1 text-foreground-subtle hover:text-foreground active:cursor-grabbing disabled:cursor-default disabled:opacity-30 aria-pressed:text-primary"
          onPointerDown={(e) => startDrag(e, key, i)}
          onPointerMove={moveDrag}
          onPointerUp={(e) => endDrag(e)}
          onPointerCancel={(e) => endDrag(e, true)}
          onKeyDown={(e) => onGripKey(e, i)}
          onBlur={() => onGripBlur(i)}
        >
          <GripVertical />
        </button>
      ),
      // One element, not a fragment: dropped into a wrapping flex row, two
      // loose buttons wrap one at a time and split ↑ from ↓. None for a list of
      // one, where both would only ever be disabled.
      arrows: !canMove || n === 1 ? null : (
        <span className="inline-flex shrink-0 items-center gap-1">
          <button
            type="button"
            id={arrowDomId(key, -1)}
            onClick={() => arrowMove(i, -1)}
            disabled={disabled || i === 0}
            aria-label={`Move ${name} up`}
            className="inline-flex items-center justify-center min-h-11 pointer-fine:min-h-6 min-w-11 pointer-fine:min-w-6 px-1 text-ui-xs text-foreground-subtle hover:text-primary disabled:opacity-30"
          >
            ↑
          </button>
          <button
            type="button"
            id={arrowDomId(key, 1)}
            onClick={() => arrowMove(i, 1)}
            disabled={disabled || i === n - 1}
            aria-label={`Move ${name} down`}
            className="inline-flex items-center justify-center min-h-11 pointer-fine:min-h-6 min-w-11 pointer-fine:min-w-6 px-1 text-ui-xs text-foreground-subtle hover:text-primary disabled:opacity-30"
          >
            ↓
          </button>
        </span>
      ),
    };

    const given = typeof rowClassName === "function" ? rowClassName(item, i) : (rowClassName ?? "");
    // 🛑 THE INDICATOR IS A BORDER, NOT AN ABSOLUTE ELEMENT. A `<tr>` inside a
    // `border-collapse` table is not a positioning context and cannot hold one;
    // a border collapses against its neighbour and the wider one wins, so the
    // same two classes draw the same line in a table and in a grid of divs.
    //
    // 🛑 `border-t-primary`, NOT `border-primary`. The all-sides utility colours
    // the row's OWN `border-b border-border` blue as well, whatever order the
    // classes are written in — Tailwind's layer order decides, not the string —
    // so the drop indicator would draw as two lines with the row between them.
    const cls = [
      given,
      "motion-safe:transition-opacity",
      moving ? "opacity-40" : "",
      dropAbove ? "border-t-2 border-t-primary" : "",
      dropBelow ? "border-b-2 border-b-primary" : "",
    ]
      .filter(Boolean)
      .join(" ");

    return createElement(
      rowAs,
      {
        key,
        className: cls,
        ...(rowAttrs?.(item, i) ?? {}),
        ref: (el: HTMLElement | null) => {
          if (el) rowEls.current.set(key, el);
          else rowEls.current.delete(key);
        },
      },
      children(item, controls),
    );
  });

  return (
    <>
      {rows}
      {mounted &&
        createPortal(
          <>
            {/* Not on screen, and that is the point — docs/copy-style.md bans a
                sentence under a control, and a screen reader has no six-dot
                glyph to recognise. Same wording the drag-and-drop libraries use,
                because the keys are the ones their users already know. */}
            <p id={howToId} className="sr-only">
              Press Space or Enter to pick up, the up and down arrow keys to move it, Space or Enter to drop, Escape to cancel.
            </p>
            <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
              {said}
            </div>
          </>,
          adminPortalRoot(),
        )}
    </>
  );
}
