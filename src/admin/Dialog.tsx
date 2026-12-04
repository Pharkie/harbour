import { useEffect, useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";

import { lockPageScroll } from "../lib/scroll-lock";

// Harbour's dialog. Design Rev B §23 — nothing else in either product opens one,
// so this defines the pattern rather than adopting it.
//
// The visual layer is `.dialog-*` in styles/global.css. What lives here is the
// BEHAVIOUR, and the behaviour is the point: every rule below exists because a
// destructive dialog that handles focus or dismissal badly teaches staff to click
// through it, which is the opposite of what a confirmation is for.

/** 520 for a question, 620 when there's an inventory to weigh, 760 for a review
 *  table. The three the spec names, and no others. */
export type DialogSize = "confirm" | "inventory" | "review";

const SIZE_CLASS: Record<DialogSize, string> = {
  confirm: "dialog-confirm",
  inventory: "dialog-inventory",
  review: "dialog-review",
};

/** Everything focusable inside the surface, in DOM order. */
const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/** The controls a dialog is opened in order to TYPE OR CHOOSE INTO — held apart
 *  from FOCUSABLE because the fallback below treats the two differently: a field
 *  is why the dialog opened, a button is the question it asks. A link is not a
 *  field (the export dialogs each carry one to the docs), so it is not where a
 *  reader is put. */
const FIELD =
  'input:not([type="hidden"]):not([disabled]),select:not([disabled]),textarea:not([disabled]),[contenteditable=""],[contenteditable="true"]';

/**
 * 🛑 WHERE FOCUS LANDS WHEN THE CALLER DID NOT SAY: NEVER THE DESTRUCTIVE
 * BUTTON.
 *
 * A confirm dialog's body is a list of sentences, so "the first focusable
 * element in the surface" is the first thing in `actions`, and `actions` is
 * authored CONFIRMING-ACTION-FIRST (§23):
 * a keyboard user pressing Enter on the row button and Enter again would take
 * the act. So the rule is the COMPONENT'S — **the field where there is one, the
 * way out where there is not** — and no dialog has to remember it:
 *
 *  1. the first field in the body, because a dialog with something to type is
 *     opened in order to type it;
 *  2. otherwise the LAST control in `actions`, which the authoring order
 *     guarantees is Cancel or Close;
 *  3. otherwise the first focusable in the surface — a dialog with neither is
 *     not a shape that exists today, and this is only so the effect below has
 *     something to aim at.
 *
 * `initialFocusRef` still wins, and is how a dialog names a particular field
 * rather than the first one. It is not needed for safety.
 */
function fallbackFocus(surface: HTMLElement | null): HTMLElement | null {
  if (!surface) return null;
  const field = surface.querySelector(".dialog-body")?.querySelector<HTMLElement>(FIELD);
  if (field) return field;
  const actions = [...(surface.querySelector(".dialog-actions")?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
  return actions[actions.length - 1] ?? surface.querySelector<HTMLElement>(FOCUSABLE);
}

/** The facts a dialog states, one per line. A list, because staff scan; and
 *  nothing here is a sentence about how to feel about the list.
 *
 *  Lives beside Dialog rather than in either of its callers: the tier archive
 *  had it first, `useConfirm` needed the same thing at twenty sites, and a
 *  second copy of six lines of markup is how two dialogs end up looking like
 *  different products. */
export function Facts({ lines }: { lines: (string | null | false)[] }) {
  const shown = lines.filter((l): l is string => Boolean(l));
  if (shown.length === 0) return null;
  return (
    <ul className="m-0 list-none p-0">
      {shown.map((l) => (
        <li key={l} className="border-b border-border py-1.5 text-ui-sm text-foreground last:border-0">
          {l}
        </li>
      ))}
    </ul>
  );
}

export function Dialog({
  open,
  onClose,
  title,
  consequence,
  size = "confirm",
  initialFocusRef,
  returnFocusRef,
  auditLine,
  actions,
  children,
}: {
  open: boolean;
  /** Called for Esc, backdrop click, and any Cancel the caller renders.
   *  CANCELLING IS THE SAFE DIRECTION — see the Esc handler below.
   *
   *  It closes and nothing else: returning focus is Dialog's job, not the
   *  caller's, and happens however this dialog came to close. */
  onClose: () => void;
  title: string;
  /** The one line under the title saying what this does. Not a restatement of
   *  the title, and not reassurance — the consequence. */
  consequence?: ReactNode;
  size?: DialogSize;
  /** Where focus lands on open. Should be the confirm FIELD, never the
   *  destructive button (§23).
   *
   *  🛑 OPTIONAL, AND THE DEFAULT IS SAFE — see `fallbackFocus`: a dialog that
   *  passes nothing opens on the first field in its body, or on the way out if
   *  it has no fields. Pass this only to name a DIFFERENT field from the first
   *  one, never to keep a dialog off its own destructive button. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** The control that opened the dialog, so dismissal returns focus there.
   *  Pass it — see the note by openerRef; `document.activeElement` is not
   *  dependable across browsers after a click. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Bottom-left: who is about to be recorded as doing this. */
  auditLine?: ReactNode;
  /** Authored DESTRUCTIVE-FIRST, Cancel last — confirming action, then the way
   *  out. Wire the way out straight to `onClose` (or the caller's own state
   *  setter): focus goes back to the opener whichever route closes the dialog,
   *  so an actions block never has to think about it.
   *
   *  On desktop that reads left-to-right as written; on mobile
   *  `.dialog-actions` stacks it as a plain column, so Cancel lands on the
   *  bottom edge, where a thumb lands by accident (Rev B §23).
   *
   *  🛑 THE ORDER IS LOAD-BEARING, not a style preference — get it backwards and
   *  the sheet offers Erase to the careless thumb. */
  actions: ReactNode;
  /** The body under the divider. Left out when the title and the consequence
   *  say everything. */
  children?: ReactNode;
}) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const descId = useId();

  // Remember who opened us, so dismissing can hand focus back. Without this,
  // closing a dialog dumps focus at the top of the document and a keyboard user
  // has to tab all the way back to the row they were on.
  //
  // `returnFocusRef` wins over `document.activeElement`, and that is not belt
  // and braces: a click does not reliably focus a <button> — Safari notably
  // doesn't — so on those browsers activeElement is <body> at open time and
  // there is nothing to return focus to. Caught by opening the real dialog and
  // reading activeElement rather than assuming the click had focused anything.
  //
  // 🛑 A LAYOUT EFFECT BECAUSE THE ONE BELOW IS. Initial focus has to land in the
  // same commit that puts the dialog on screen (see its note), and layout effects
  // run before passive ones — so had this stayed passive, focus would already be
  // on the dialog's own Cancel by the time it read `document.activeElement`, and
  // every dialog would "return" focus to a button it had just unmounted. The two
  // effects are ordered by declaration, and that order is the whole contract.
  useLayoutEffect(() => {
    if (!open) return;
    const active = document.activeElement as HTMLElement | null;
    openerRef.current = returnFocusRef?.current ?? (active && active !== document.body ? active : null);
  }, [open, returnFocusRef]);

  // 🛑 FOCUS GOES BACK ON THE WAY OUT, AND THE WAY OUT IS NOT ONE ROUTE.
  //
  // Dialog owns two routes out, Esc and the backdrop, but every caller closes
  // by a third: a Cancel or Close button in `actions`, wired to `onClose` or to
  // its own `setOpen(false)`, neither of which Dialog can see. Restoring in a
  // CLEANUP makes the route irrelevant: Esc, backdrop, the caller's button, the
  // confirming action, and the parent unmounting the dialog outright all end
  // with this effect tearing down. Nothing in an actions block has to know.
  //
  // Keyed on `open` alone, deliberately: `returnFocusRef` may change identity
  // while the dialog is open (MemberDetail swaps openers when a record is
  // archived), and a cleanup firing then would yank focus off the open surface.
  // The capture effect above re-reads it; this one only restores.
  useEffect(() => {
    if (!open) return;
    return () => {
      const opener = openerRef.current;
      // Detached is not a failure to handle — a record erased from under its
      // own dialog takes the button that opened it. Focus stays where it is,
      // which is what it would do anyway.
      if (opener?.isConnected) opener.focus();
    };
  }, [open]);

  // Initial focus: the confirm field, NEVER the destructive button. A dialog
  // that opens with the irreversible action focused can be triggered by a
  // return-key reflex from the keystroke that opened it.
  //
  // 🛑 IN THE SAME COMMIT THAT PUTS THE DIALOG ON SCREEN, not a `setTimeout` in a
  // passive effect. That gap would be a defect at both ends: between the dialog
  // painting and the timer firing, focus is still on the OPENER, outside the
  // modal, so a second Enter re-enters the handler that opened it and a screen
  // reader announces a surface its user is not in; then the timer lands and
  // takes focus back from wherever the operator has meanwhile put it, so the
  // next Enter can answer Cancel to a question they had already moved past.
  //
  // A layout effect, so there is no window at all rather than a shorter one: it
  // runs before the browser paints, so no observer — a keystroke, a spec, an
  // assistive technology — can reach the dialog before focus is inside it. The
  // admin is `client:only`, so there is no server render to warn about.
  useLayoutEffect(() => {
    if (!open) return;
    // Only on the way IN. The deps re-run this if a caller's `initialFocusRef`
    // changes identity while the dialog is open, and moving focus then is the
    // same theft in a slower form.
    if (surfaceRef.current?.contains(document.activeElement)) return;
    // 🛑 WHEN AND WHERE ARE TWO SEPARATE RULES, and this line is where they meet.
    // The layout effect above settles WHEN focus lands; `fallbackFocus` settles
    // WHERE it lands when the caller named nothing. The first focusable in the
    // surface would be, in a confirm dialog, the destructive button.
    const target = initialFocusRef?.current ?? fallbackFocus(surfaceRef.current);
    // preventScroll, then reset the body to the TOP.
    //
    // The confirm field is usually the LAST thing in a dialog, so focusing it
    // normally scrolls the body down to reach it — and the reader opens the
    // dialog already past the part they are supposed to read: on a tall one (the
    // erase dialog), the two-column inventory, which §25 calls the dialog's
    // content, would sit off the top of the screen.
    //
    // Focus still lands on the field, so a keyboard user types straight into
    // it; they simply see the beginning first, like everyone else.
    target?.focus({ preventScroll: true });
    const body = surfaceRef.current?.querySelector<HTMLElement>(".dialog-body");
    if (body) body.scrollTop = 0;
  }, [open, initialFocusRef]);

  // Esc closes and returns focus to the opener; Tab is trapped inside.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const items = [...(surfaceRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter((el) => el.offsetParent !== null);
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      // Wrap at both ends. Focus never leaves the dialog while it is open —
      // tabbing onto the page behind a modal lets someone edit the very record
      // the dialog is asking about.
      if (e.shiftKey && (active === first || !surfaceRef.current?.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  // The page behind must not scroll under the scrim, and the scrim reaches the
  // right-hand edge (`lockPageScroll`).
  useEffect(() => {
    if (!open) return;
    return lockPageScroll();
  }, [open]);

  if (!open) return null;

  return (
    <div className="dialog-scrim">
      {/* Backdrop click cancels, like Esc. A destructive dialog that traps you
          encourages clicking through it — so the easy gesture is always the safe
          one, and the irreversible action is the one that costs a deliberate act.

          A real <button> rather than a handler on the scrim div: same pattern as
          the photo lightbox in MemberDetail, and it keeps the click target out of
          the accessibility tree and out of the tab order, where it would
          otherwise be an unlabelled stop. Esc is the keyboard route. */}
      <button
        type="button"
        aria-hidden
        tabIndex={-1}
        className="absolute inset-0 cursor-default"
        onClick={onClose}
      />
      <div
        ref={surfaceRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={consequence ? descId : undefined}
        // `relative` so the surface stacks above the absolutely-positioned
        // backdrop button that precedes it.
        className={`dialog-surface relative ${SIZE_CLASS[size]}`}
      >
        <div className="px-6 pb-4 pt-5">
          <h2 id={titleId} className="font-serif text-ui-section font-semibold">{title}</h2>
          {consequence && (
            <p id={descId} className="mt-1.5 text-ui-sm leading-relaxed text-foreground-muted">{consequence}</p>
          )}
        </div>

        {/* Only when there IS a body. A confirm-only dialog passes {null}, and
            rendering the div unconditionally gave it an empty bordered band —
            40px of nothing with a rule above it, between the sentence the
            reader is weighing and the button they are about to press. Every
            confirm in Harbour had it. The .dialog-body query above tolerates
            the absence: it is `if (body)`. */}
        {children != null && children !== false && <div className="dialog-body border-t border-border px-6 py-5">{children}</div>}

        <div className="dialog-footer px-6 py-4">
          {/* Left: who this will be recorded as. Empty span keeps the actions
              right-aligned when there is no audit line. */}
          <span className="text-ui-xs leading-[1.45] text-foreground-subtle">{auditLine}</span>
          <span className="dialog-actions flex shrink-0 items-center gap-2">{actions}</span>
        </div>
      </div>
    </div>
  );
}
