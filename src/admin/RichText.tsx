import Link from "@tiptap/extension-link";
import { TableKit } from "@tiptap/extension-table";
import { EditorContent, useEditor, useEditorState, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import {
  ContactFormNode,
  DocumentsListNode,
  EventsTeaserNode,
  FormEmbedNode,
  ListDepthCap,
  LiveFigureNode,
  PageButtonNode,
  PageCallout,
  PageFaqNode,
  PageImage,
  PageMediaContext,
  SectionPagesNode,
  type PageLibrary,
  type PageMedia,
} from "./page-nodes";
import { INSERTS, INSERT_GROUPS, INSERT_MENU_LABEL, escapeNodeSelection, groupId } from "./page-inserts";
import { btn, keepEditorFocus, LINK_HTML_ATTRIBUTES, sameStoredBody, sameTabTarget, serialise, toggleProps, useLitOnceFocused } from "./rich-text-shared";
import { SlashInsert, SlashPanel, type SlashEvent } from "./SlashMenu";
import { TypeAhead } from "./TypeAhead";
import { usePrompt } from "./usePrompt";
import { isInternalHref } from "../lib/site-routes";
import type { LinkablePage } from "../lib/page-nodes";
import { inputRowCls } from "./field-styles";

/** Re-exported for the admin. The type lives in `lib/` so a node view can
 *  read it without importing the toolbar that imports the node views. */
export type { LinkablePage };

/** The insert catalogue lives in `page-inserts.ts` so the slash-menu
 *  extension can read it without importing this file, which imports the
 *  extension. Re-exported here for the tests and the admin. */
export { INSERT_GROUPS, INSERT_MENU_LABEL, escapeNodeSelection, placeBlock, type InsertItem } from "./page-inserts";

// The page editor. ONE WYSIWYG BODY, with a LOCKED SCHEMA — which is the whole
// point: the organisation writes the words, the design system keeps the type. Headings
// are h2/h3 only (the page's h1 is its heading field), and there is no colour,
// no font, no alignment and no arbitrary HTML — none of which the sanitiser
// would keep anyway (lib/html-sanitize.ts drops class and style outright).
//
// Not Markdown (docs/website-editing.md): the organisation's editor is not technical,
// and a mistyped `##` is a live page with punctuation in it.
//
// 🛑 WHAT THE SCHEMA ALLOWS AND WHAT THE SANITISER ALLOWS ARE NOT THE SAME LIST,
// and they are not meant to be: the sanitiser is the backstop for imported and
// pasted markup, so it is deliberately wider. The rule that matters is that
// anything allowed by BOTH must be styled in `.prose-page`. h4–h6, small, mark,
// sup, sub, q, cite and pre pass the sanitiser and have no styling — they cannot
// arrive through this editor, so the exposure is import-only, but turning one of
// them on here would put an unstyled tag on a live page. `code` is the one that
// is on in both, and it is styled, because /privacy uses it for two hostnames.

/** The whole schema, exported so a test can run it rather than describe it. */
export const EDITOR_EXTENSIONS = [
  StarterKit.configure({
    // h2 and h3. An h1 inside the body would compete with the page's own
    // heading, and h4+ is a depth no page here has ever needed.
    heading: { levels: [2, 3] },
    // Off: each is either a developer concern or something the design system
    // owns. `horizontalRule` has the divider; `codeBlock` has nothing.
    codeBlock: false,
    horizontalRule: false,
    link: false,
    // 🛑 UNDERLINE IS OFF, and `u` is dropped from the page sanitiser to match.
    // Underlined text on the web reads as a broken link, so it is the one
    // formatting that makes a page look wrong rather than merely plain — and it
    // would otherwise arrive through a paste, since there is no button for it.
    // Nothing on the site uses one.
    underline: false,
  }),
  // 🛑 TABLES ARE PARSED, NOT OFFERED.
  //
  // The extension stays so a table that already exists — pasted from Word, or
  // in imported content — keeps its rows and is editable rather than being
  // silently flattened on the next save. There is no button, and that is
  // deliberate: a table in a WYSIWYG is a layout tool people reach for and then
  // cannot control, especially on a phone, and the rates on
  // /about/publications/advertising read perfectly well as a list.
  TableKit.configure({ table: { resizable: false } }),
  // `data-page-id` survives a round trip, which is what makes an internal link
  // an internal link: the renderer rewrites the href from the id, so the link
  // follows its target when the page moves or is renamed. Without this the
  // attribute is stripped on the way through the editor and the link decays
  // into a typed address.
  Link.extend({
    addAttributes() {
      return {
        ...this.parent?.(),
        ...sameTabTarget,
        "data-page-id": {
          default: null,
          parseHTML: (el: HTMLElement) => el.getAttribute("data-page-id"),
          renderHTML: (attrs: Record<string, unknown>) => (attrs["data-page-id"] ? { "data-page-id": attrs["data-page-id"] } : {}),
        },
      };
    },
  }).configure({
    openOnClick: false,
    // A link the editor writes is a link to somewhere the organisation chose. Anything
    // else is what the sanitiser is for.
    protocols: ["http", "https", "mailto"],
    HTMLAttributes: LINK_HTML_ATTRIBUTES,
  }),
  // The things that cannot be words. See admin/page-nodes.tsx for why each one
  // is here and why nothing else is.
  PageImage,
  PageCallout,
  DocumentsListNode,
  FormEmbedNode,
  LiveFigureNode,
  // A button, a contact form for any page, an events teaser as cards, and a
  // question that opens.
  PageButtonNode,
  ContactFormNode,
  EventsTeaserNode,
  PageFaqNode,
  // The hub pages own list of children, read from the navigation tree rather
  // than typed (docs/site-navigation.md, decision 9).
  SectionPagesNode,
  ListDepthCap,
];

/** Re-exported: `serialise` lives in a leaf module so the event description's
 *  editor can use it without importing the page node views along with it. The
 *  page editor and its tests ask for it here. */
export { serialise } from "./rich-text-shared";

/**
 * The insert-block menu. A real `role="menu"`, because it is one: `↓`/`↑` move,
 * `Home`/`End` jump, `Esc` closes and hands focus back to the button, and the
 * button says `aria-expanded` rather than looking pressed — a filled toolbar
 * button on this bar means "the caret is inside this formatting", and a panel
 * being open is not that (docs/keyboard.md).
 *
 * 🛑 IT SAYS "INSERT BLOCK", NOT "INSERT". Every button on this bar inserts
 * something; what this one offers is the things that are BLOCKS. The words are
 * `INSERT_MENU_LABEL` so the button, the menu, the slash panel's heading and
 * docs/website-editing.md cannot say three different things.
 */
function InsertMenu({ editor }: { editor: Editor }) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const close = useCallback((toButton: boolean) => {
    setOpen(false);
    if (toButton) buttonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, close]);

  // Focus follows the active item, so a screen reader announces what the arrow
  // keys just moved to rather than leaving focus parked on the button.
  useEffect(() => {
    if (open) menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[active]?.focus();
  }, [open, active]);

  const onKey = (e: React.KeyboardEvent) => {
    const keys: Record<string, number | undefined> = {
      ArrowDown: (active + 1) % INSERTS.length,
      ArrowUp: (active - 1 + INSERTS.length) % INSERTS.length,
      Home: 0,
      End: INSERTS.length - 1,
    };
    const next = keys[e.key];
    if (next !== undefined) {
      e.preventDefault();
      setActive(next);
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
      return;
    }
    // Tab leaves the menu, so the menu goes with it. Every other item is
    // tabIndex -1, so without this the panel is left hanging open behind
    // whatever focus moved to.
    if (e.key === "Tab") close(false);
  };

  return (
    <span className="relative">
      <button
        ref={buttonRef}
        type="button"
        className={btn(false)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => {
          setActive(0);
          setOpen((o) => !o);
        }}
        onKeyDown={(e) => {
          if (e.key !== "ArrowDown" || open) return;
          e.preventDefault();
          setActive(0);
          setOpen(true);
        }}
      >
        {INSERT_MENU_LABEL}
      </button>
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={INSERT_MENU_LABEL}
          tabIndex={-1}
          className="absolute left-0 top-full z-20 mt-1 flex min-w-44 flex-col rounded-(--radius-lg) border border-border bg-surface py-1 shadow-(--shadow-e2)"
          onKeyDown={onKey}
        >
          {/* Grouped as `role="group"` with an `aria-labelledby` heading, so a
              screen reader hears "Forms, 3 items" the way a sighted reader sees
              the heading. The headings are NOT menuitems and carry no tab stop:
              the roving index runs over INSERTS, which is the flattened list,
              so ↓ walks items and steps over the headings. */}
          {INSERT_GROUPS.map((group) => (
            // 🛑 The id is SLUGGED. "Lists and facts" as an id contains spaces,
            // which is not a valid HTML id, so aria-labelledby would silently fail
            // to resolve it and the group would have no accessible name.
            <div key={group.label} role="group" aria-labelledby={`${menuId}-${groupId(group.label)}`} className="flex flex-col">
              <span id={`${menuId}-${groupId(group.label)}`} className="px-3 pb-0.5 pt-2 text-ui-xs uppercase tracking-wide text-foreground-subtle">
                {group.label}
              </span>
              {group.items.map((item) => {
                const i = INSERTS.indexOf(item);
                return (
                  <button
                    key={item.label}
                    type="button"
                    role="menuitem"
                    tabIndex={i === active ? 0 : -1}
                    className="px-3 py-1.5 text-left text-ui-sm text-foreground hover:bg-accent focus:bg-accent focus:outline-none"
                    onClick={() => {
                      setOpen(false);
                      escapeNodeSelection(editor);
                      item.insert(editor);
                    }}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </span>
  );
}

function Toolbar({ editor, pages, onHeight }: { editor: Editor; pages: LinkablePage[]; onHeight: (px: number) => void }) {
  const [picking, setPicking] = useState(false);
  const { prompt, promptDialog } = usePrompt();
  const pickerRef = useRef<HTMLDivElement>(null);
  const pageBtnRef = useRef<HTMLButtonElement>(null);
  const barRef = useRef<HTMLDivElement>(null);

  // 🛑 MEASURED, NOT ASSUMED. The bar WRAPS — at 390px it is three rows, and
  // opening the internal-link picker adds a fourth — so the inset the editor
  // needs to keep the caret clear of it is not a number that can be written
  // down. Reported upward and fed to ProseMirror as its scroll margin.
  useEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => onHeight(el.getBoundingClientRect().height));
    ro.observe(el);
    onHeight(el.getBoundingClientRect().height);
    return () => ro.disconnect();
  }, [onHeight]);

  const closePicker = useCallback(
    (refocusEditor = true) => {
      setPicking(false);
      if (refocusEditor) editor.chain().focus().run();
    },
    [editor],
  );

  // Escape, and a click anywhere else, both close it. TypeAhead's own Escape
  // closes its suggestion list and never tells the parent, so without this the
  // panel would stay open with no way out.
  useEffect(() => {
    if (!picking) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      closePicker();
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (pickerRef.current?.contains(target) || pageBtnRef.current?.contains(target)) return;
      closePicker(false);
    };
    // Capture, so this runs before TypeAhead swallows the key for its own list.
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown);
    };
  }, [picking, closePicker]);

  const linkToPage = (page: LinkablePage) => {
    // The href always, so the HTML is correct wherever it is read. The id only
    // when there is one: a developer page has no record to follow.
    const attrs: Record<string, string | null> = { href: `/${page.slug}`, "data-page-id": page.pageId ?? null };
    editor.chain().focus().extendMarkRange("link").setLink(attrs as { href: string }).run();
    closePicker();
  };

  // 🛑 READ THROUGH useEditorState, NOT off `editor` DIRECTLY.
  //
  // `useEditor` does not re-render on a transaction — v3 made that opt-in and
  // marks the opt-in legacy — so a toolbar that calls `editor.isActive(...)`
  // during render reads whatever was true when it last rendered and never
  // updates: the link states, Bold and Heading would all freeze.
  //
  // useEditorState subscribes and re-renders only when these values change.
  // Nothing is lit until the editor has had focus (`useLitOnceFocused`).
  const caretMarks = useEditorState({
    editor,
    selector: ({ editor: e }) => {
      const linkAttrs = e.getAttributes("link") as { href?: string; "data-page-id"?: string | null };
      const inLink = e.isActive("link");
      // Both kinds of link are <a>, so only the href and the id tell them apart.
      const internal = inLink && (!!linkAttrs["data-page-id"] || isInternalHref(linkAttrs.href));
      return {
        bold: e.isActive("bold"),
        italic: e.isActive("italic"),
        h2: e.isActive("heading", { level: 2 }),
        h3: e.isActive("heading", { level: 3 }),
        bulletList: e.isActive("bulletList"),
        orderedList: e.isActive("orderedList"),
        blockquote: e.isActive("blockquote"),
        table: e.isActive("table"),
        linkHref: linkAttrs.href ?? null,
        linkPageId: linkAttrs["data-page-id"] ?? null,
        inInternalLink: internal,
        inExternalLink: inLink && !internal,
      };
    },
  });
  const marks = useLitOnceFocused(editor, caretMarks);

  const { inInternalLink, inExternalLink } = marks;
  const inLink = inInternalLink || inExternalLink;
  const linkAttrs = { href: marks.linkHref ?? undefined, "data-page-id": marks.linkPageId };

  /** The page the caret's link points at, so re-opening the picker starts from
   *  where the link already is rather than from nothing. */
  const currentTarget = inInternalLink
    ? pages.find((p) => (linkAttrs["data-page-id"] ? p.pageId === linkAttrs["data-page-id"] : `/${p.slug}` === linkAttrs.href))
    : undefined;

  const setLink = async () => {
    const previous = editor.getAttributes("link").href as string | undefined;
    // 🛑 THE SELECTION IS TAKEN BEFORE THE DIALOG AND PUT BACK AFTER IT, AND
    // WITHOUT THIS THE LINK GOES ON NOTHING.
    //
    // Focus moves to the dialog's field and, on close, Dialog hands focus back
    // to the element that opened it — the contenteditable — which lands a
    // COLLAPSED caret in it. ProseMirror's DOM observer then reads that back into
    // its own state, so by the time the address arrives the range the writer
    // highlighted is gone.
    //
    // What that looks like is worse than an error: `setLink` on an empty
    // selection sets a STORED MARK, so the toolbar lights up and offers Unlink
    // — the editor believes there is a link — while the document has no `<a>`
    // in it at all and the words are unchanged. The e2e asserts the anchor, not
    // the button state.
    const { from, to } = editor.state.selection;
    const href = await prompt({
      title: previous ? "Edit the link" : "Add a link",
      label: "Link address",
      initialValue: previous ?? "https://",
      submitLabel: previous ? "Update the link" : "Add the link",
      cancelLabel: previous ? "Leave it as it is" : "Don’t add it",
      // The sanitiser drops an address it does not like, which means the link
      // silently becomes plain text on the published page and the person who
      // wrote it never finds out. Refuse it here, where they can fix it.
      //
      // 🛑 IN THE DIALOG, BESIDE THE FIELD: the question stays open with the typed
      // value in it and the refusal under the box, so correcting a missing
      // `https://` is two keystrokes rather than the whole address again.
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
    {/* 🛑 STICKY, because the frame is taller than the screen: on a page of
        thousands of words, formatting a paragraph two thirds down must not
        mean scrolling up to press a button and back down to see what it did.

        `top-0` with no offset is right HERE and would be wrong in most admin
        screens: the admin chrome scrolls away with the page (Shell.tsx — the
        header is a plain flex row, not fixed), so nothing is waiting at the top
        of the viewport to be cleared. `z-10` puts it over the prose it slides
        across; the Insert-block menu it contains is z-20 inside that, and the
        portalled type-aheads are z-70, so the stack still reads top-down.

        The other half of not-covering-the-text is in RichText below: the bar's
        measured height becomes ProseMirror's scroll margin, so the caret is
        scrolled to UNDER the bar rather than behind it. */}
    <div ref={barRef} className="sticky top-0 z-10 flex flex-wrap items-center gap-0.5 border-b border-border bg-recessed px-1.5 py-1">
      <button type="button" {...toggleProps(marks.bold)} onClick={() => editor.chain().focus().toggleBold().run()} title="Bold" aria-label="Bold">
        <strong>B</strong>
      </button>
      <button type="button" {...toggleProps(marks.italic)} onClick={() => editor.chain().focus().toggleItalic().run()} title="Italic" aria-label="Italic">
        <em>I</em>
      </button>
      <span className="mx-1 h-4 w-px bg-border" />
      <button type="button" {...toggleProps(marks.h2)} onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}>
        Heading
      </button>
      <button type="button" {...toggleProps(marks.h3)} onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}>
        Subheading
      </button>
      <span className="mx-1 h-4 w-px bg-border" />
      <button type="button" {...toggleProps(marks.bulletList)} onClick={() => editor.chain().focus().toggleBulletList().run()}>
        Bullets
      </button>
      <button type="button" {...toggleProps(marks.orderedList)} onClick={() => editor.chain().focus().toggleOrderedList().run()}>
        Numbers
      </button>
      <button type="button" {...toggleProps(marks.blockquote)} onClick={() => editor.chain().focus().toggleBlockquote().run()}>
        Quote
      </button>
      <span className="mx-1 h-4 w-px bg-border" />
      {/* Selecting words and linking them to another page of the site is the
          commonest link anybody writes. "Internal" rather than "a page",
          because "link to a page" does not say it cannot be any page on the
          internet.

          NOT styled with btn(picking). On this toolbar the filled state means
          "the caret is inside this formatting" — Bold, Heading, Bullets all say
          that — so using it for "a panel is open" would make the button look
          stuck in a mode it is not in. This one opens a panel; `aria-expanded`
          says so without borrowing a meaning that belongs to something else.

          🛑 AND IT DOES NOT CARRY `keepEditorFocus`, UNLIKE EVERY BUTTON ABOVE
          IT. Nor does Insert block. Those two are the deliberate exceptions:
          they open a panel that TAKES focus on purpose — the type-ahead's
          `focusOnMount`, the menu's roving tabindex — so holding focus in the
          text would fight them. The defect `keepEditorFocus` fixes is stored
          marks being lost by what you type NEXT, and nothing is typed into the
          editor next here: both of these end in a selection-based transaction,
          which survives a blur. Don't "finish the job" by adding it. */}
      <button
        ref={pageBtnRef}
        type="button"
        className={btn(inInternalLink)}
        aria-pressed={inInternalLink}
        aria-expanded={picking}
        onClick={() => (picking ? closePicker() : setPicking(true))}
        title="Link to another page of this site"
      >
        Internal link
      </button>
      <button type="button" {...toggleProps(inExternalLink)} onClick={() => void setLink()} title="Link to an address elsewhere, or an email address">
        External link
      </button>
      {/* Only while the caret is IN one: the way to remove a link without
          deleting the words and typing them again. */}
      {inLink && (
        <button type="button" className={btn(false)} {...keepEditorFocus} onClick={() => editor.chain().focus().extendMarkRange("link").unsetLink().run()} title="Remove this link">
          Unlink
        </button>
      )}
      <span className="mx-1 h-4 w-px bg-border" />
      <InsertMenu editor={editor} />
      {picking && (
        <div ref={pickerRef} className="mt-1 flex w-full items-center gap-2">
          <TypeAhead
            items={pages.map((p) => ({ id: p.id, label: p.heading, sub: `/${p.slug}` }))}
            onPick={(item) => {
              const page = pages.find((p) => p.id === item.id);
              if (page) linkToPage(page);
            }}
            placeholder={currentTarget ? `Currently ${currentTarget.heading}. Search pages…` : "Search pages…"}
            ariaLabel="Choose a page to link to"
            inputClassName={`${inputRowCls} text-ui-sm`}
            minChars={1}
            suggestOnEmpty={8}
            clearOnPick
            focusOnMount
          />
          <button type="button" className="shrink-0 px-1.5 text-ui-xs text-foreground-subtle hover:text-foreground" onClick={() => closePicker()} aria-label="Close">
            Cancel
          </button>
        </div>
      )}
    </div>
    {/* OUTSIDE the bar, not inside it. The bar is `sticky z-10`, which is a
        stacking context: a modal rendered within it is painted inside that
        context and lands under the Insert-block menu's z-20 and the portalled
        type-aheads' z-70. Nothing renders until a question is open. */}
    {promptDialog}
    </>
  );
}

const EMPTY_MEDIA: PageLibrary = { files: [], folders: [], uploadImage: async () => null };

/** The editing surface's own classes. Named because it is set TWICE — once at
 *  creation and again by the scroll-margin effect below, which has to restate
 *  it: `setOptions` replaces `editorProps` wholesale rather than merging. Two
 *  copies of a literal is how the editor loses its styling in silence. */
const EDITOR_CLASS = "prose-page min-h-[24rem] px-3 py-2 focus:outline-none";

export function RichText({
  html,
  onChange,
  pages = [],
  media = EMPTY_MEDIA,
}: {
  html: string;
  onChange: (html: string) => void;
  pages?: LinkablePage[];
  /** The image and file libraries, fetched ONCE by the page editor and read by
   *  the node views through context. */
  media?: PageLibrary;
}) {
  const [slash, setSlash] = useState<SlashEvent | null>(null);
  const [barHeight, setBarHeight] = useState(40);
  /** The slash panel owns the highlight, so it owns ↑/↓/Enter. A ref rather
   *  than a prop: the extension is built once, and the handler changes on every
   *  keystroke as the list filters. */
  const slashKeys = useRef<(e: KeyboardEvent) => boolean>(() => false);
  const registerSlashKeys = useCallback((h: (e: KeyboardEvent) => boolean) => {
    slashKeys.current = h;
  }, []);

  // 🛑 BUILT ONCE. `useEditor` re-creates the editor when its extensions
  // change, which would throw away the document mid-edit — so the array is
  // memoised and the two callbacks in it are stable.
  const extensions = useMemo(
    () => [...EDITOR_EXTENSIONS, SlashInsert.configure({ onEvent: setSlash, onKeyDown: (e: KeyboardEvent) => slashKeys.current(e) })],
    [],
  );

  /** The body the owner and the editor last agreed on: what the editor last
   *  emitted, or what it was last re-seeded with. See the re-seed below. */
  const agreed = useRef<string | null>(null);

  const editor = useEditor({
    extensions,
    content: html,
    // The admin is a client-only island, so there is no SSR pass to match.
    immediatelyRender: false,
    onUpdate: ({ editor: e }) => {
      const out = serialise(e);
      agreed.current = out;
      onChange(out);
    },
    editorProps: { attributes: { class: EDITOR_CLASS } },
  });

  /**
   * 🛑 THE STICKY BAR MUST NOT COVER THE LINE BEING TYPED, and ProseMirror is
   * the only thing that can prevent it: the browser scrolls the caret to the
   * top of the viewport, which is precisely where the bar is.
   *
   * `scrollMargin` is the gap ProseMirror leaves around the caret when it
   * scrolls it into view; `scrollThreshold` is how close to the edge the caret
   * has to get before it bothers. Both take the bar's MEASURED height (it
   * wraps to three rows on a phone) plus a line of air.
   *
   * Set through `setOptions` rather than in `useEditor` above because the
   * height is not known until the bar has rendered, and changes when it
   * re-wraps.
   */
  useEffect(() => {
    if (!editor) return;
    const inset = barHeight + 12;
    editor.setOptions({
      editorProps: {
        attributes: { class: EDITOR_CLASS },
        scrollMargin: { top: inset, bottom: 24, left: 0, right: 0 },
        scrollThreshold: { top: inset, bottom: 24, left: 0, right: 0 },
      },
    });
  }, [editor, barHeight]);

  // Re-seed only when the incoming value is genuinely different from what the
  // editor holds. Setting content on every render would move the caret to the
  // start on each keystroke.
  // Re-seed when the OWNER changes the html out from under us — restoring a
  // version, or switching page. Not on our own edits: serialise(editor) is what
  // we just emitted, so comparing against it is what stops the feedback loop.
  //
  // 🛑 "" IS A REAL VALUE: restoring an empty version must empty the editor, or
  // the next save writes an empty page the editor was not showing. The null
  // case is the caller's: PageEditor renders a loading box rather than an empty
  // editor while `body` is null, so "" reaching here always means "make it
  // empty".
  //
  // 🛑 AND THE COMPARISON IS `sameStoredBody`, NOT `!==`. The stored body and
  // the editor's own output spell an empty attribute differently — `data-faq`
  // against `data-faq=""` — so on any page with a callout, an FAQ or a
  // default-variant button the two strings never match, and re-seeding on every
  // save would move the caret: `setContent` maps the selection through a
  // full-document replace, so a caret at a node boundary comes back in the node
  // BELOW it, mid-sentence (#464; see `sameStoredBody`).
  //
  // 🛑 AND OUR OWN ECHO IS SKIPPED BY WHAT WE EMITTED, NOT BY WHAT THE EDITOR
  // HOLDS NOW, because the two can be a transaction apart. Typing `/pages` and
  // pressing Enter runs two transactions in one keypress: the `/pages` comes
  // out, which emits a body without it, and then the block goes in. The block
  // has a React node view, and Tiptap renders a new node view with `flushSync`,
  // which flushes the first body into PageEditor and runs this effect IN THE
  // MIDDLE of the insert. Compared against the editor, the stale body would
  // read as the owner changing the page, and `setContent` would drop the block
  // while the editor goes on drawing it (#711;
  // tests/e2e/admin-website.spec.ts places a block by "/" and reads it back off
  // the published page).
  useEffect(() => {
    if (!editor) return;
    if (agreed.current !== null && sameStoredBody(html, agreed.current)) return;
    if (!sameStoredBody(html, serialise(editor))) editor.commands.setContent(html, { emitUpdate: false });
    agreed.current = html;
  }, [editor, html]);

  // The linkable pages reach the node views through the SAME context the
  // libraries do, rather than as a second prop threaded down: a button's page
  // picker and the toolbar's internal-link picker must offer one list, and
  // PageEditor already fetches it once for the toolbar.
  const withPages: PageMedia = { ...media, pages };

  if (!editor) return null;
  return (
    <PageMediaContext.Provider value={withPages}>
      {/* 🛑 bg-surface, NOT bg-recessed. A band on the ground recedes, which
          is right for the toolbar (it sets its own bg-recessed) and wrong for
          what is underneath it: this is a WYSIWYG showing the page, and the
          page is white, so a beige typing area would be the editor disagreeing
          with its own preview. */}
      <div className="rounded border border-border bg-surface">
        <Toolbar editor={editor} pages={pages} onHeight={setBarHeight} />
        <EditorContent editor={editor} />
        {/* Type `/` and the same blocks open at the caret. The panel portals
            itself out of this frame, so nothing around it can clip it. */}
        <SlashPanel event={slash} editor={editor} registerKeys={registerSlashKeys} />
      </div>
    </PageMediaContext.Provider>  );
}
