import Link from "@tiptap/extension-link";
import { EditorContent, useEditor, useEditorState, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useCallback, useEffect, useState } from "react";

import { btn, keepEditorFocus, LINK_HTML_ATTRIBUTES, sameStoredBody, sameTabTarget, serialise, toggleProps, useLitOnceFocused } from "./rich-text-shared";
import { usePrompt } from "./usePrompt";

/**
 * Rich text with NOTHING but text in it — the second editor, for a field that
 * belongs to a record which already owns everything else.
 *
 * 🛑 THE ABSENCES ARE THE FEATURE. No image, no block library, no slash menu.
 * An event keeps its promotional image, speakers, links and attachments as
 * FIELDS, because the platform reuses them — the listing card, the attend
 * reminder, the exports — and a picture dropped into the prose is a second route
 * to something that already has one, landing somewhere no card can read it.
 * What upgrades is the TEXT: bold, italic, headings, lists and links, with the
 * same feel and the same sticky toolbar as the website editor.
 *
 * 🛑 THE SCHEMA MATCHES `sanitizeRichTextHtml`, AND HAS TO. A tag the editor can
 * make but the sanitiser drops is the worst failure this pair has: the person
 * sees their table on screen, saves, and it is gone on the next reload with
 * nothing to tell them why. So the table and image extensions are absent
 * rather than merely unbuttoned: a paste that carries one loses it
 * immediately, in front of them.
 */
export const BASIC_EXTENSIONS = [
  StarterKit.configure({
    // 🛑 h4 AND h5, NOT the website editor's h2/h3, AND THE REASON IS THE
    // DOCUMENT OUTLINE. A page body is the page: its headings sit directly
    // under the h1. A description does not — it is printed under
    // `<h2>About this event</h2>`, between the event's own h1 and the
    // `<h2>Speakers</h2>` after it, and the page prints these h4/h5 one rank
    // up, as h3/h4 (`headingsOnEventPage`). A stored h2 or h3 there would sit
    // level with "About this event" or above it, which a screen reader reads as
    // the description starting a new section of the page, and it puts
    // "Bursaries" on a level with "Speakers" rather than inside the text it
    // belongs to.
    //
    // Two levels, not more, and the buttons still say Heading and Subheading —
    // the writer is choosing a rank within their own text, and the tag that
    // rank becomes is the page's business, not theirs.
    heading: { levels: [4, 5] },
    codeBlock: false,
    horizontalRule: false,
    // There is no button for a quote, so one could only arrive by paste — and it
    // would render as a pull-quote nobody asked for.
    blockquote: false,
    link: false,
    // Off for the reason it is off in the page editor: underlined text on the
    // web reads as a broken link. It arrives by paste, never by button.
    underline: false,
  }),
  Link.extend({
    addAttributes() {
      return { ...this.parent?.(), ...sameTabTarget };
    },
  }).configure({
    openOnClick: false,
    protocols: ["http", "https", "mailto"],
    HTMLAttributes: LINK_HTML_ATTRIBUTES,
  }),
];

function Toolbar({ editor, onHeight }: { editor: Editor; onHeight: (px: number) => void }) {
  const [bar, setBar] = useState<HTMLDivElement | null>(null);
  const { prompt, promptDialog } = usePrompt();

  // Measured, not assumed: the bar wraps to two rows on a narrow admin column,
  // and the height is what keeps the caret from scrolling underneath it.
  useEffect(() => {
    if (!bar) return;
    const ro = new ResizeObserver(() => onHeight(bar.getBoundingClientRect().height));
    ro.observe(bar);
    onHeight(bar.getBoundingClientRect().height);
    return () => ro.disconnect();
  }, [bar, onHeight]);

  // Read through useEditorState, never off `editor` during render: `useEditor`
  // does not re-render on a transaction, so a toolbar that asks `isActive` in
  // its render body freezes on whatever was true last time. Nothing is lit
  // until the editor has had focus (`useLitOnceFocused`).
  const caretMarks = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      bold: e.isActive("bold"),
      italic: e.isActive("italic"),
      h4: e.isActive("heading", { level: 4 }),
      h5: e.isActive("heading", { level: 5 }),
      bulletList: e.isActive("bulletList"),
      orderedList: e.isActive("orderedList"),
      link: e.isActive("link"),
    }),
  });
  const marks = useLitOnceFocused(editor, caretMarks);

  const setLink = async () => {
    const previous = editor.getAttributes("link").href as string | undefined;
    // 🛑 THE SELECTION IS TAKEN NOW AND PUT BACK AFTER — see RichText.tsx for
    // the mechanism. Awaiting a dialog means focus leaves the text and comes
    // back, and what comes back is a caret rather than the words that were
    // highlighted.
    const { from, to } = editor.state.selection;
    const href = await prompt({
      title: previous ? "Edit the link" : "Add a link",
      label: "Link address",
      initialValue: previous ?? "https://",
      submitLabel: previous ? "Update the link" : "Add the link",
      cancelLabel: previous ? "Leave it as it is" : "Don’t add it",
      // Refused in the DIALOG, beside the box the address was typed into — see
      // the twin of this in RichText.tsx. An address the sanitiser dislikes is
      // dropped on save, which turns the link into plain text on the public
      // page and tells nobody, so it has to be caught while the writer is still
      // here, with the typed address still in the box.
      //
      // 🛑 AN EMPTY ADDRESS IS A MISTAKE, NOT A WAY TO UNLINK: the Unlink button
      // does exactly that and is on screen whenever the caret is in a link.
      validate: (v) => {
        if (!v) return "Give the link an address.";
        return /^(https?:\/\/|mailto:|\/)/i.test(v) ? null : "A link has to start with https://, mailto: or / for a page on this site.";
      },
    });
    // 🛑 BACKING OUT PUTS THE SELECTION BACK TOO, not just the successful path.
    // Otherwise pressing the button, changing your mind and pressing it again
    // finds a caret where the highlighted words were, and the second attempt
    // links nothing.
    if (href === null) {
      editor.chain().focus().setTextSelection({ from, to }).run();
      return;
    }
    editor.chain().focus().setTextSelection({ from, to }).extendMarkRange("link").setLink({ href }).run();
  };

  return (
    <>
    {/* Sticky for the reason the page editor's bar is (#187): an event
        description runs to thousands of words, and formatting a paragraph two
        thirds down should not mean scrolling up to press a button and back
        down to see what it did. `top-0` — the admin header scrolls away with
        the page, so nothing is waiting at the top of the viewport to be
        cleared. */}
    <div ref={setBar} className="sticky top-0 z-10 flex flex-wrap items-center gap-0.5 border-b border-border bg-recessed px-1.5 py-1">
      <button type="button" {...toggleProps(marks.bold)} onClick={() => editor.chain().focus().toggleBold().run()} title="Bold" aria-label="Bold">
        <strong>B</strong>
      </button>
      <button type="button" {...toggleProps(marks.italic)} onClick={() => editor.chain().focus().toggleItalic().run()} title="Italic" aria-label="Italic">
        <em>I</em>
      </button>
      <span className="mx-1 h-4 w-px bg-border" />
      <button type="button" {...toggleProps(marks.h4)} onClick={() => editor.chain().focus().toggleHeading({ level: 4 }).run()}>
        Heading
      </button>
      <button type="button" {...toggleProps(marks.h5)} onClick={() => editor.chain().focus().toggleHeading({ level: 5 }).run()}>
        Subheading
      </button>
      <span className="mx-1 h-4 w-px bg-border" />
      <button type="button" {...toggleProps(marks.bulletList)} onClick={() => editor.chain().focus().toggleBulletList().run()}>
        Bullets
      </button>
      <button type="button" {...toggleProps(marks.orderedList)} onClick={() => editor.chain().focus().toggleOrderedList().run()}>
        Numbers
      </button>
      <span className="mx-1 h-4 w-px bg-border" />
      <button type="button" {...toggleProps(marks.link)} onClick={() => void setLink()} title="Link to an address, or an email address">
        Link
      </button>
      {/* Only while the caret is in one — otherwise there is nothing to remove. */}
      {marks.link && (
        <button type="button" className={btn(false)} {...keepEditorFocus} onClick={() => editor.chain().focus().extendMarkRange("link").unsetLink().run()} title="Remove this link">
          Unlink
        </button>
      )}
    </div>
    {/* OUTSIDE the bar, not inside it. The bar is `sticky z-10`, which is a
        stacking context: a modal rendered within it is painted inside that
        context and can end up under the editor's own z-20 and z-70 layers.
        Nothing renders until a question is open. */}
    {promptDialog}
    </>
  );
}

/** Set twice — at creation and again by the scroll-margin effect, which has to
 *  restate it because `setOptions` replaces `editorProps` wholesale rather than
 *  merging. Two copies of the literal is how an editor loses its styling in
 *  silence. */
const EDITOR_CLASS = "prose-page prose-event min-h-[10.5rem] px-3 py-2 focus:outline-none";

export function RichTextBasic({ html, onChange, label }: { html: string; onChange: (html: string) => void; label: string }) {
  const [barHeight, setBarHeight] = useState(36);
  const onHeight = useCallback((px: number) => setBarHeight(px), []);

  const editor = useEditor({
    extensions: BASIC_EXTENSIONS,
    content: html,
    // The admin is a client-only island; there is no SSR pass to match.
    immediatelyRender: false,
    onUpdate: ({ editor: e }) => onChange(serialise(e)),
    // `Labelled` is a div with a span, not a <label>, so the editing surface
    // would otherwise have no accessible name at all.
    editorProps: { attributes: { class: EDITOR_CLASS, "aria-label": label } },
  });

  // The sticky bar must not cover the line being typed, and ProseMirror is the
  // only thing that can prevent it: the browser scrolls the caret to the top of
  // the viewport, which is where the bar is.
  useEffect(() => {
    if (!editor) return;
    const inset = barHeight + 12;
    editor.setOptions({
      editorProps: {
        attributes: { class: EDITOR_CLASS, "aria-label": label },
        scrollMargin: { top: inset, bottom: 24, left: 0, right: 0 },
        scrollThreshold: { top: inset, bottom: 24, left: 0, right: 0 },
      },
    });
  }, [editor, barHeight, label]);

  // Re-seed only when the OWNER changes the value out from under us — the save
  // round trip returns the sanitised HTML, and switching event remounts. Not on
  // our own edits: `serialise(editor)` is what we just emitted, so comparing
  // against it is what stops the feedback loop re-seeding under the typist —
  // which moves a caret sitting at a node boundary into the node below it
  // (#464; see `sameStoredBody`).
  //
  // `sameStoredBody` rather than `!==`, for the reason RichText.tsx gives: the
  // sanitiser and the editor spell an empty attribute differently, and a string
  // comparison reads that as a change somebody made.
  useEffect(() => {
    if (editor && !sameStoredBody(html, serialise(editor))) editor.commands.setContent(html, { emitUpdate: false });
  }, [editor, html]);

  if (!editor) return null;
  return (
    /* bg-surface, not bg-recessed: this is a WYSIWYG, so the typing area is
       showing the page, and the page is white. The toolbar sets its own
       recessed band. */
    <div className="rounded border border-border bg-surface">
      <Toolbar editor={editor} onHeight={onHeight} />
      <EditorContent editor={editor} />
    </div>
  );
}
