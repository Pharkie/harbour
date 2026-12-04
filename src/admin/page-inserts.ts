import type { JSONContent } from "@tiptap/core";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";

import { EMBED_GROUPS, EMBED_LABELS, type EmbedKind } from "../lib/site-blocks";

// WHAT CAN BE PLACED IN A PAGE — the one catalogue, read by BOTH doors into it:
// the toolbar's "Insert block" menu and the slash menu that opens at the caret
// (admin/RichText.tsx, admin/SlashMenu.tsx). It lives in its own module for
// exactly that reason — the slash menu is an editor extension, so a list kept
// in RichText.tsx would have the toolbar importing the extension importing the
// toolbar.
//
// 🛑 ONE LIST, NOT TWO. The whole point of the slash menu is that it offers the
// same blocks under the same names; two lists would drift the first time
// somebody adds a block to one of them.

/**
 * What can be PLACED in a page, as opposed to typed into one. The list is
 * short because the line is static-versus-dynamic rather than
 * structure-versus-content: everything a rich-text editor does natively is
 * typing (docs/website-editing.md).
 *
 * Each inserts a node with a sensible default and lets the node itself be
 * changed afterwards — an image with no picture chosen shows the picker, a
 * documents list starts on Policies. That is one decision at insert time
 * instead of two, and the second one is where it belongs: on the thing.
 */
export type InsertItem = {
  label: string;
  insert: (editor: Editor) => void;
  /**
   * Extra words the slash menu will match on, for the items whose LABEL is the
   * organisation's word and not the one a hand reaches for. Somebody typing `/faq` means
   * "Question and answer" and `/image` means "Picture"; neither matches by
   * label, and a slash menu that answers "no blocks" to the obvious word is
   * worse than no slash menu.
   *
   * 🛑 THESE ARE SEARCH TERMS, NOT NAMES. Nothing on screen ever shows one —
   * the menu shows the label, here and in the toolbar, and the rule that the
   * label is the thing (docs/copy-style.md) is untouched.
   */
  keywords?: string[];
};

/**
 * 🛑 INSERT NEVER REPLACES. Clicking inside a placed block — its folder picker,
 * its remove control, anywhere — can leave ProseMirror holding the NODE as the
 * selection, and `insertContent` writes over whatever is selected, so choosing
 * a folder on a document list and then inserting a callout would delete the
 * list in silence. Before any insert runs, a selected node is escaped to a
 * caret just after it.
 */
export function escapeNodeSelection(editor: Editor): void {
  if (!(editor.state.selection instanceof NodeSelection)) return;
  editor.commands.command(({ tr, dispatch }) => {
    if (!dispatch) return true;
    const after = tr.doc.resolve(Math.min(tr.selection.to + 1, tr.doc.content.size));
    tr.setSelection(TextSelection.near(after, 1));
    return true;
  });
}

/**
 * Place a whole object, and leave the caret AFTER it.
 *
 * 🛑 Without the second half, inserting one leaves it SELECTED — and the next
 * thing inserted replaces it, in silence: a documents list and then a
 * donation form would give one donation form and no list.
 *
 * Two commands rather than one chain: the paragraph the caret moves into is
 * the trailing one StarterKit adds after a block that cannot hold text, and
 * that only exists once the first transaction has been applied.
 */
export function placeBlock(editor: Editor, node: JSONContent): void {
  editor.chain().focus().insertContent(node).run();
  editor.commands.command(({ tr, dispatch }) => {
    if (!dispatch) return true;
    const after = tr.doc.resolve(Math.min(tr.selection.to + 1, tr.doc.content.size));
    tr.setSelection(TextSelection.near(after, 1));
    return true;
  });
}

/**
 * Blocks that are not embeds but belong in the embeds' groups.
 *
 * An embed is one fixed piece of machinery chosen by name; a contact form or
 * an events teaser carries its own settings, so it is a node with attributes
 * rather than an entry in EMBED_KINDS. The reader does not care about that
 * distinction — "Send us a message" is a form and belongs under Forms — so the
 * menu joins them here.
 *
 * 🛑 KEYED ON THE GROUP LABEL, which is a string, so a renamed group would
 * silently drop its extras. `tests/unit/page-embeds.test.ts` fails if a key
 * here names no group.
 */
const EXTRA_INSERTS: Record<string, InsertItem[]> = {
  Forms: [{ label: "Send us a message", insert: (e: Editor) => placeBlock(e, { type: "contactForm" }), keywords: ["contact", "enquiry", "email"] }],
  "Lists and facts": [
    { label: "Events, as three cards", insert: (e: Editor) => placeBlock(e, { type: "eventsTeaser" }), keywords: ["events", "diary", "workshops"] },
    // Under "Lists and facts" rather than "Content": it is a live list of what
    // the site already knows, which is what separates this group from the forms
    // above it.
    {
      label: "Pages in this section",
      insert: (e: Editor) => placeBlock(e, { type: "sectionPages" }),
      keywords: ["children", "sub-pages", "navigation", "index", "contents"],
    },
  ],
};

const embedItems = (kinds: readonly EmbedKind[]): InsertItem[] =>
  kinds.map((kind) => ({ label: EMBED_LABELS[kind], insert: (e: Editor) => placeBlock(e, { type: "formEmbed", attrs: { embed: kind } }) }));

/**
 * 🛑 GROUPED, AND EVERY EMBED IS ITS OWN ITEM. The choice is made IN the menu:
 * you are not inserting "a form or list" and then choosing from a dropdown of
 * unrelated things, you are inserting the mailing-list signup. The group
 * headings carry the distinction the labels alone could not.
 */
export const INSERT_GROUPS: { label: string; items: InsertItem[] }[] = [
  {
    label: "Content",
    items: [
      { label: "Picture", insert: (e) => placeBlock(e, { type: "pageImage" }), keywords: ["image", "photo", "photograph"] },
      // Not placeBlock: a callout is words, so the caret belongs INSIDE it, on
      // the empty paragraph it starts with.
      {
        label: "Callout",
        insert: (e) => void e.chain().focus().insertContent({ type: "pageCallout", content: [{ type: "paragraph" }] }).run(),
        keywords: ["aside", "note", "box"],
      },
      { label: "Button", insert: (e) => placeBlock(e, { type: "pageButton" }), keywords: ["link", "call to action"] },
      // Same as the callout: the answer is words, so the caret starts in it.
      // The question is a box in the frame, and empty is the honest starting
      // state — a placeholder question would get published by somebody who
      // filled in the answer and did not notice the label.
      {
        label: "Question and answer",
        insert: (e) => void e.chain().focus().insertContent({ type: "pageFaq", content: [{ type: "paragraph" }] }).run(),
        keywords: ["faq", "accordion", "question"],
      },
      // Inline, so the caret is already after it and the sentence carries on.
      { label: "Live number", insert: (e) => void e.chain().focus().insertContent({ type: "liveFigure" }).run(), keywords: ["count", "statistic", "figure"] },
    ],
  },
  ...EMBED_GROUPS.map((g) => ({ label: g.label, items: [...embedItems(g.kinds), ...(EXTRA_INSERTS[g.label] ?? [])] })),
  {
    label: "Files",
    items: [{ label: "Document list", insert: (e) => placeBlock(e, { type: "documentsList" }), keywords: ["files", "documents", "policies", "downloads"] }],
  },
];

/** A group heading's id. Lowercase, hyphenated: an HTML id may not contain
 *  whitespace, and an aria-labelledby that cannot resolve is an unnamed group. */
export const groupId = (label: string): string => label.toLowerCase().replace(/[^a-z0-9]+/g, "-");

/** Flattened, because the keyboard moves through ITEMS and the headings are not
 *  stops — a roving index over a list containing headings would land on one. */
export const INSERTS: InsertItem[] = INSERT_GROUPS.flatMap((g) => g.items);

/**
 * The vocabulary, in ONE place: the toolbar button, the menu it opens, the
 * slash menu's own heading and docs/website-editing.md all say the same words.
 * "Insert block", not "Insert": every button on that toolbar inserts
 * something, and what this menu is for is the things that are BLOCKS.
 */
export const INSERT_MENU_LABEL = "Insert block";

/** Slash-menu filtering: label first, then the hand-reached-for words. Both
 *  case-insensitive substring, the same contract as TypeAhead's search. */
export function matchInserts(query: string): { label: string; items: InsertItem[] }[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return INSERT_GROUPS;
  const hit = (i: InsertItem) => `${i.label} ${(i.keywords ?? []).join(" ")}`.toLowerCase().includes(needle);
  return INSERT_GROUPS.map((g) => ({ label: g.label, items: g.items.filter(hit) })).filter((g) => g.items.length > 0);
}
