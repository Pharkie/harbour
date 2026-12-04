/**
 * An event's description, which is stored in ONE column in TWO formats.
 *
 * 🛑 THERE IS NO MIGRATION, AND THAT IS THE DESIGN. The events imported from
 * WordPress hold plain text with blank lines between paragraphs and never a
 * `<`, so there is nothing ambiguous to guess at. Rewriting them to HTML would
 * be a data migration that leaves the PREVIOUS app version rendering `<p>` as
 * visible punctuation on a public page, which the expand-contract rule forbids
 * (docs/conventions.md). So the column keeps what it holds, every reader
 * converts, and a row becomes HTML the first time somebody saves it in the
 * editor. The two formats can coexist indefinitely; nothing has to be finished.
 *
 * The discriminator is what the editor EMITS, not what a string contains: Tiptap
 * serialises a document as a block element, always, so a description that starts
 * with one is rich and anything else is text. "Members pay < £20" in legacy
 * text therefore stays text, where a contains-a-`<` test would call it markup
 * and escape the rest of the paragraph into it.
 */

/**
 * The block elements a stored description can open with.
 *
 * The editor writes p, h4, h5, ul or ol — h4/h5 rather than h2/h3 because the
 * description is printed under a section heading on the event page (see
 * admin/RichTextBasic.tsx and `headingsOnEventPage` below). h2 and h3 are here
 * anyway: recognising MORE things as rich is harmless, because rich text is
 * then handed to the sanitiser, which drops what the schema does not allow.
 * Failing to recognise it is the
 * dangerous direction — the value would be escaped and shown as tags.
 */
const RICH_START = /^\s*<(?:p|h[2-5]|ul|ol)[\s>]/i;

/** True when the stored value is editor HTML rather than legacy plain text. */
export function isRichDescription(stored: string | null | undefined): boolean {
  return !!stored && RICH_START.test(stored);
}

/** The stored value trimmed, with every line ending as `\n`. */
const unixNewlines = (stored: string | null | undefined): string => (stored ?? "").replace(/\r\n?/g, "\n").trim();

const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * The description as HTML — for the editor to load and for the public page to
 * render.
 *
 * 🛑 THE PARAGRAPHS ARE THE WHOLE POINT. Seeding Tiptap with legacy text
 * directly would be seeding it with HTML that happens to contain newlines, and
 * HTML does not have newlines: a description of nine paragraphs would open as
 * one wall of prose, and the first save would store it that way. So a blank
 * line becomes a `<p>` and a single newline becomes a `<br>`, made explicit in
 * the markup so the editor can hold it too.
 *
 * Runs of three or more newlines are one paragraph break, as legacy rows need.
 * Windows (`\r\n`) and old Mac (`\r`) line endings count as newlines: some
 * imported WordPress rows hold them.
 */
export function descriptionToHtml(stored: string | null | undefined): string {
  const s = unixNewlines(stored);
  if (!s) return "";
  if (isRichDescription(s)) return s;
  return s
    .split(/\n[ \t]*\n+/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

/**
 * The description's headings at the ranks they take on the event page: stored
 * h4/h5, shown as h3/h4 under the page's h2 "About this event", so the outline
 * runs h1, h2, h3 with no level skipped.
 *
 * 🛑 THE STORED RANKS STAY h4/h5. They are the editor's schema and the
 * sanitiser's allowlist, and every saved description holds them; the rank a
 * heading takes is the page's business, so the page shifts it as it prints. Takes SANITISED
 * html, where every `<` in text is already `&lt;`, so the only `<h4` left is a
 * tag.
 */
export function headingsOnEventPage(html: string): string {
  return html.replace(/<(\/?)h([45])(?=[\s>])/gi, (_m, close: string, n: string) => `<${close}h${Number(n) - 1}`);
}

/** The handful of entities Tiptap and sanitize-html write. `&amp;` LAST, or
 *  `&amp;lt;` decodes twice and becomes a tag. */
const ENTITIES: [RegExp, string][] = [
  [/&nbsp;/g, " "],
  [/&quot;/g, '"'],
  [/&#0?39;|&apos;/g, "'"],
  [/&lt;/g, "<"],
  [/&gt;/g, ">"],
  [/&amp;/g, "&"],
];

/**
 * The description as plain text, for the places that cannot take markup: the
 * `.ics` feed (iCalendar DESCRIPTION is a text property — tags would show as
 * tags in Google Calendar), the page's `<meta name="description">`, and the
 * excerpt in a reminder email.
 *
 * Legacy text passes straight through. Block ends become blank lines and `<li>`
 * ends become single ones, so a bulleted agenda reads as a list rather than as
 * one run-on sentence.
 */
export function descriptionToText(stored: string | null | undefined): string {
  const s = unixNewlines(stored);
  if (!s) return "";
  if (!isRichDescription(s)) return s;
  const stripped = s
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<\/(?:p|h[2-6]|ul|ol|blockquote)>/gi, "\n\n")
    .replace(/<[^>]*>/g, "");
  return ENTITIES.reduce((acc, [re, to]) => acc.replace(re, to), stripped)
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
