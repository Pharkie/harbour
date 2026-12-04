import type { Editor } from "@tiptap/react";
import { useEffect, useState, type MouseEvent } from "react";

/**
 * The pieces both editors need, in a module that imports neither of them.
 *
 * 🛑 THAT IS THE WHOLE REASON THIS FILE EXISTS. `RichText.tsx` pulls in
 * `page-nodes.tsx` — every node view, the media pickers, the slash panel — and
 * the event editor needs none of it. Importing the toolbar's button styling
 * from there would drag the page editor's entire bundle into the event screen
 * for the sake of one `className`. A leaf module costs nothing.
 */

/**
 * A toolbar button. Filled means "the caret is inside this formatting".
 *
 * 🛑 `min-h-11 min-w-11` IS THE §61 TAP TARGET, on both editors' bars: the
 * rule is one decision for the admin, not per screen. `inline-flex` +
 * centring so the label sits in the middle of the bigger box rather than at its top left.
 *
 * 🛑 `shrink-0 whitespace-nowrap` GOES WITH `min-w-11`. These are flex items on
 * a wrapping bar: with a min-width but no shrink guard the buttons collapse to
 * exactly 44px wide while labels like "Internal link" overflow the box. The
 * words still look right; what is wrong is the hit area and the fill behind
 * it, which only measuring shows.
 */
export const btn = (active: boolean): string =>
  `inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center whitespace-nowrap rounded px-2 py-1 text-ui-xs ${active ? "bg-foreground text-background" : "text-foreground-subtle hover:bg-accent hover:text-foreground"}`;

/**
 * 🛑 THE CLICK MUST NOT TAKE FOCUS OFF THE TEXT.
 *
 * `mousedown` on a `<button>` moves DOM focus out of the contenteditable;
 * `chain().focus()` puts it back, but not before the next keystrokes have been
 * typed against an editor that is not focused, and ProseMirror's stored marks
 * do not reach them: press Bold and type, and the first few letters come out
 * unbolded, with nothing to tell you.
 *
 * `preventDefault` on mousedown is the fix and the standard one: the button
 * still receives its click, focus never leaves the text, and there is no race to
 * lose. A keyboard user is unaffected — this prevents the focus a MOUSE press
 * would take, not tabbing.
 *
 * 🛑 The e2e that covers it types at machine speed straight after the click,
 * and must not be given a wait: the speed is what exposes the race, and a
 * wait would certify the bug.
 */
export const keepEditorFocus = { onMouseDown: (e: MouseEvent) => e.preventDefault() };

/** A toggle: `aria-pressed` says what the fill only shows, and the press keeps
 *  the caret in the text (see `keepEditorFocus`). */
export const toggleProps = (on: boolean) => ({ "aria-pressed": on, className: btn(on), ...keepEditorFocus });

/**
 * 🛑 EVERY LINK OPENS IN THE SAME TAB, internal and external: the accessible
 * default, and the reader's to change. Tiptap's Link writes `target="_blank"`
 * unless told otherwise and keeps one it reads from stored or pasted HTML, so
 * both editors switch it off twice: no default (`LINK_HTML_ATTRIBUTES`) and
 * nothing parsed (`sameTabTarget`). The sanitiser drops it as well, which is
 * what cleans bodies saved before this.
 */
export const LINK_HTML_ATTRIBUTES = { rel: "noopener", target: null };
export const sameTabTarget = { target: { default: null, parseHTML: () => null, renderHTML: () => ({}) } };

/** The values a toolbar reads off the editor: a flag, or a link's attribute. */
type ToolbarState = Record<string, boolean | string | null>;

/**
 * The toolbar's state, with nothing lit until the editor has had focus once.
 *
 * Before then there is no caret, and ProseMirror's opening selection would
 * light whatever block it sits in: a page ending in a numbered list opened with
 * Numbers on. Once the editor has been focused the toolbar follows the caret,
 * and a later blur does not unlight it.
 */
export function useLitOnceFocused<T extends ToolbarState>(editor: Editor, state: T): T {
  const [focused, setFocused] = useState(() => editor.isFocused);
  useEffect(() => {
    if (focused) return;
    const on = () => setFocused(true);
    editor.on("focus", on);
    return () => {
      editor.off("focus", on);
    };
  }, [editor, focused]);
  if (focused) return state;
  return Object.fromEntries(Object.entries(state).map(([k, v]) => [k, typeof v === "boolean" ? false : null])) as T;
}

/**
 * The body, as it is stored.
 *
 * 🛑 EVERY COMPARISON WITH THE STORED VALUE GOES THROUGH THIS, not through
 * `getHTML()`. StarterKit's TrailingNode keeps an empty paragraph at the foot of
 * the document so there is somewhere to put the caret after a picture — that is
 * an editing affordance, not content, and it renders on the public page as a
 * blank gap. Stripping it in one place and comparing raw HTML in another would
 * make the re-seed fire on every keystroke — and every one of those moves a
 * caret sitting at a node boundary into the node below it (see
 * `sameStoredBody`).
 */
export function serialise(editor: Editor): string {
  const html = editor.getHTML().replace(/<p><\/p>$/, "");
  return html === "<p></p>" ? "" : html;
}

/**
 * Is the stored body the same body the editor is showing?
 *
 * 🛑 NOT `===`, AND THE DIFFERENCE IS A LOST CARET ON EVERY SAVE. The two sides
 * come from two different serialisers and they spell an EMPTY ATTRIBUTE
 * differently: `sanitizePageHtml` writes `<details data-faq>`, and the node
 * views' `renderHTML` emits `<details data-faq="">` (page-nodes.tsx). Neither is
 * wrong — in HTML they are the same attribute with the same empty value — but a
 * string comparison says they differ, so on any page carrying a callout, an FAQ
 * or a button left on its default variant, `html !== serialise(editor)` would
 * be true the instant a save came back, and the re-seed would run on every
 * save.
 *
 * 🛑 WHAT THAT COSTS (#464, tests/unit/page-node-roundtrip.test.ts): node views are
 * REUSED and undo is unaffected, but a caret sitting at a NODE BOUNDARY moves,
 * because `setContent` maps the selection through a full-document replace. At
 * the end of the prose it comes back inside the FAQ question below it, and the
 * next words land in somebody else's question.
 *
 * The comparison goes through the BROWSER'S OWN serialiser, which spells both
 * the same way. A regex over the string would be shorter and wrong: `x=""` can
 * occur in a sentence somebody typed, and there is no way to tell that from an
 * attribute without parsing.
 *
 * The stored side is left alone deliberately — the sanitiser is the authority
 * on what a body looks like at rest, and this is the editor learning to read it.
 */
export function sameStoredBody(stored: string, fromEditor: string): boolean {
  if (stored === fromEditor) return true;
  // Server-rendered, or any environment without a DOM: the strings are all
  // there is, and they have already been found to differ.
  if (typeof document === "undefined") return false;
  const canonical = (html: string): string => {
    const t = document.createElement("template");
    t.innerHTML = html;
    return t.innerHTML;
  };
  return canonical(stored) === canonical(fromEditor);
}
