import sanitizeHtml from "sanitize-html";

import { isInternalHref } from "./site-routes.js";

// Allowlist sanitiser for journal article body HTML. The column is rendered
// with `set:html` / `dangerouslySetInnerHTML` (a stored-XSS sink for unclean
// input), so EVERY write of body HTML passes through here first. Scripts,
// event handlers, iframes, styles and unknown tags are dropped; only safe
// scholarly markup survives.
//
// 🛑 AND EVERY WRITE OF THE HTML GALLEY'S BYTES. `api/journal/galley/[id]`
// serves an html galley INLINE as `text/html` from Harbour's own origin; the
// route's sandboxed, script-free CSP is the second line and this is the first.
// The rendition and the body are the same document; sanitising one and not the
// other just moves the sink.
//
// 🛑 "EVERY" IS ENFORCED, NOT ASSERTED. The content pipeline is the one thing
// in this system deliberately containerised as untrusted (a PDF parser with a
// CVE history; see services/pipeline-client.ts), so its output files are
// sanitised like any other input. tests/unit/html-sanitize-chokepoint.test.ts
// lists the writers and fails if one of them stops calling in, or if a new one
// appears.

// A merged cell's span is a small positive whole number (the archive's largest
// is far under 100); anything else is dropped, so a table cannot be made to
// claim thousands of columns.
const keepSpans = (tagName: string, attribs: Record<string, string>) => {
  const kept: Record<string, string> = { ...attribs };
  for (const name of ["colspan", "rowspan"]) {
    const v = kept[name];
    if (v !== undefined && !(/^[1-9]\d?$/.test(v.trim()))) delete kept[name];
    else if (v !== undefined) kept[name] = v.trim();
  }
  return { tagName, attribs: kept };
};

// Print numbers some lists a., b. or i., ii.; the galleys carry that as
// `<ol type>`. Only the five HTML values survive, and `start` is a small whole
// number (the corpus has `start="0"` and `start="2"`).
const keepOlAttrs = (tagName: string, attribs: Record<string, string>) => {
  const kept: Record<string, string> = { ...attribs };
  if (kept.type !== undefined && !["1", "a", "A", "i", "I"].includes(kept.type.trim())) delete kept.type;
  else if (kept.type !== undefined) kept.type = kept.type.trim();
  // CSS cannot tell type="a" from type="A" (HTML matches the value
  // case-insensitively, and the case-sensitive flag is not shipped), so the
  // upper-case ones carry a class the stylesheet keys on.
  if (kept.type === "A" || kept.type === "I") kept.class = "ol-upper";
  else delete kept.class;
  if (kept.start !== undefined && !/^\d{1,3}$/.test(kept.start.trim())) delete kept.start;
  else if (kept.start !== undefined) kept.start = kept.start.trim();
  return { tagName, attribs: kept };
};

const OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    "p", "br", "hr", "span", "div",
    "h2", "h3", "h4", "h5", "h6",
    "em", "i", "strong", "b", "u", "s", "sup", "sub", "small", "mark", "abbr",
    "a", "blockquote", "q", "cite",
    "ul", "ol", "li",
    "figure", "figcaption", "img",
    "table", "thead", "tbody", "tfoot", "tr", "th", "td", "caption",
    "code", "pre",
  ],
  allowedAttributes: {
    th: ["colspan", "rowspan"],
    td: ["colspan", "rowspan"],
    // `data-page-id` marks an INTERNAL link written by the page editor. The
    // renderer rewrites its href from that id at render time, so the link
    // follows the target when the page moves. Dropping the attribute here would
    // silently turn a living link back into a typed address.
    a: ["href", "title", "id", "rel", "target", "data-page-id"],
    img: ["src", "alt", "title", "width", "height"],
    abbr: ["title"],
    ol: ["type", "start"],
    "*": ["id"], // anchor targets for footnotes etc.; style intentionally dropped, class allowlisted below
  },
  // 🛑 THE FOUR PIPELINE WRAPPERS, NAMED, AND THEY ARE LOAD-BEARING. Every
  // article body the content pipeline produces carries them, and two things
  // read them:
  //
  //  1. `.article-body .jats-notes` in global.css is what gives the endnotes
  //     block its rule and its "Notes" heading (a `::before`). Without the
  //     class the notes run on as an unlabelled numbered list.
  //  2. `endMatterCounts` in services/archive-checker.ts counts notes, bios and
  //     provenance by matching `<div … class="…jats-notes…">` in `body_html`.
  //     With the class gone it answers 0 for all three, and the Archive Checker
  //     reports every article as having no end matter.
  //
  // The list is the corpus, not a guess: the real galley files carry `class`
  // on `div` and nowhere else, with these four values and no others. Named
  // rather than globbed as `jats-*`, because a wildcard silently admits a fifth
  // wrapper that nothing styles and nothing counts.
  allowedClasses: {
    div: ["jats-notes", "jats-bios", "jats-provenance", "jats-reviewed-work"],
    ol: ["ol-upper"],
  },
  // Only safe URL schemes; relative links allowed. No javascript:/data: (except images).
  allowedSchemes: ["http", "https", "mailto"],
  // 🛑 AN ARTICLE'S PICTURES ARE EMBEDDED, NEVER FETCHED FROM ELSEWHERE. A
  // remote `src` would have the reader's browser ask a third party for it as
  // the article opens, telling that party who read what. The real galleys'
  // pictures are all `data:`. A link out stays: the reader chooses to follow it.
  allowedSchemesByTag: { img: ["data"] },
  allowProtocolRelative: false,
  // Drop the contents of disallowed embedded content entirely.
  //
  // 🛑 `title` IS HERE BECAUSE THE PIPELINE SHIPS A WHOLE DOCUMENT. Most galley
  // files are `<!DOCTYPE html><html><head><title>Full Text</title></head><body>…`.
  // `html`/`head`/`body` are not allowed, so they vanish and their children
  // survive, which is right. But a disallowed tag's TEXT is kept by default, so
  // without `title` here the words "Full Text" would be prepended to the article
  // as body copy.
  nonTextTags: ["style", "script", "textarea", "option", "noscript", "title"],
  // Harden links opened from the reader.
  transformTags: {
    a: sanitizeHtml.simpleTransform("a", { rel: "noopener nofollow ugc" }, true),
    ol: keepOlAttrs,
    th: keepSpans,
    td: keepSpans,
  },
};

/** Sanitise article body HTML to the scholarly allowlist. Null/empty → null. */
export function sanitizeArticleHtml(html: string | null | undefined): string | null {
  const trimmed = html?.trim();
  if (!trimmed) return null;
  const clean = sanitizeHtml(trimmed, OPTIONS).trim();
  return clean || null;
}

/**
 * The same allowlist over an HTML galley's BYTES — the rendition that goes into
 * object storage, not the column.
 *
 * It exists as its own entry point because the file is a second sink and the
 * two are easy to confuse: `api/journal/galley/[id]` serves the html rendition
 * with `content-disposition: inline` and `content-type: text/html` on Harbour's
 * own origin. A caller that sanitises the body and stores the file raw has
 * fixed the sink a reader looks at and left the one an attacker would use.
 *
 * UTF-8 in, UTF-8 out. Nothing decodable survives that `sanitizeArticleHtml`
 * would not keep, so a galley written through here can be read back into
 * `body_html` unchanged.
 */
export function sanitizeArticleHtmlBytes(bytes: Uint8Array): Uint8Array {
  return new TextEncoder().encode(sanitizeArticleHtml(new TextDecoder().decode(bytes)) ?? "");
}

/**
 * An anchor the page editor wrote to point at another Harbour page: the target
 * is `data-page-id` and the href is a placeholder the renderer fills in.
 *
 * 🛑 THE HREF STILL HAS TO BE HARMLESS. Carrying an id is not on its own a
 * promise the link stays on the site — this runs on pasted HTML too, and
 * `<a href="https://evil.example" data-page-id="…">` would otherwise skip the
 * hardening and keep its outbound href whenever the id failed to resolve. So an
 * id counts only over a placeholder or an address that is already internal.
 */
const isPageLinkHref = (attribs: Record<string, string>): boolean =>
  !!attribs["data-page-id"] && (!attribs.href || attribs.href === "#" || isInternalHref(attribs.href));

/**
 * The Society's own page copy, which is NOT a third-party journal article and must
 * not be sanitised as though it were. It differs from `OPTIONS` in three ways:
 *
 *  1. Table attributes. The editor writes `colspan`, `rowspan` and `<ol start>`;
 *     `OPTIONS` would strip them on SAVE while the editor kept showing the
 *     correct version until the next reload, so the person who made it could
 *     not tell. Merged cells are what a rates table is made of.
 *
 *  2. Anchor hardening. `rel="noopener nofollow ugc"` is right for article HTML
 *     imported from OJS, third-party text of unknown provenance. On the
 *     Society's own prose it would tell search engines not to follow its own
 *     internal links and declare its copy user-generated, while sitemap.xml
 *     lists those pages specifically so they ARE crawled. Here only an
 *     outbound link gets it.
 *
 *  3. Pictures. An article's are embedded only; a page's may be hosted
 *     anywhere.
 */
const PAGE_OPTIONS: sanitizeHtml.IOptions = {
  ...OPTIONS,
  // 🛑 `u` IS DROPPED HERE, and Underline is off in the editor's schema to match.
  // Underlined text on the web reads as a broken link, so it is the one piece of
  // formatting that makes a page look wrong rather than merely plain — and it
  // only arrives through a paste, since the toolbar does not offer it.
  // Nothing on the site uses one; an imported ARTICLE still may, which is why
  // this is the page list and not `OPTIONS`.
  // 🛑 `details`/`summary` ARE THE ACCORDION, and there is no JavaScript behind
  // them. A question that opens and closes is a browser feature — keyboard
  // operable, findable by the page's own find-in-page, announced as a
  // disclosure by a screen reader, and correct with scripting turned off. The
  // alternative, a scripted toggle, would need an inline handler, and those
  // are dead under the production build's CSP
  // (docs/conventions.md). Styled in `.prose-page details` — an allowed tag
  // with no styling is how a page comes to look broken rather than plain.
  allowedTags: [...(OPTIONS.allowedTags as string[]).filter((tag) => tag !== "u"), "aside", "details", "summary"],
  // A page's pictures are the Society's own choice, wherever they are hosted.
  allowedSchemesByTag: { img: ["http", "https", "data"] },
  allowedAttributes: {
    ...OPTIONS.allowedAttributes,
    // Merged cells and column groups: what a rates table is made of.
    th: ["colspan", "rowspan", "scope", "headers", "id"],
    td: ["colspan", "rowspan", "headers", "id"],
    // A numbered list that resumes after a paragraph has to resume at the right
    // number — /constitution is 3,336 words of numbered clauses.
    ol: ["start", "reversed", "type", "id"],
    // 🛑 NO `target`: every link on a page opens in the same tab, the
    // accessible default. The editor no longer writes one, and this runs on
    // every save AND every render, so a body stored with `target="_blank"`
    // renders without it and loses it at its next save.
    a: ["href", "title", "id", "rel", "data-page-id"],
    // 🛑 THE DYNAMIC PLACEHOLDERS, AND THEY MUST SURVIVE A SAVE.
    //
    // A page is one HTML body, so the things that CANNOT be text — a live
    // documents list, a donation form, a figure that counts something — sit in
    // it as empty elements carrying a data attribute, resolved at render time
    // exactly the way `data-page-id` resolves an internal link.
    //
    // Strip these and the element survives as an empty div: the policies page
    // renders a blank space where its list should be, the editor still shows
    // the placeholder until the next reload, and nobody can tell what happened.
    // That is why they are named here rather than left to `*`.
    // `data-folder` is a folder uuid. `data-category` (a fixed category string)
    // is deliberately NOT here: a page still carrying it loses it on the next
    // save, which is the right way round: the renderer ignores it, so the page
    // is visibly missing its list rather than quietly listing the wrong thing.
    //
    // The other blocks add their own configuration to the same element: a
    // button's words, address and style; a send-a-message form's recipient KEY
    // (never an address — see lib/contact-topics.ts); an events teaser's count.
    // `data-page-id` is here as well as on `a`, because an internal button
    // follows a moved page by exactly the mechanism a prose link does.
    //
    // 🛑 `data-event-category` IS NOT HERE AND IS NOT AN OVERSIGHT. It has no
    // block that writes it: the teaser takes a count only, because the category
    // vocabulary is DB rows a website editor's role cannot read, and a filter
    // stored by slug empties itself the day somebody renames one.
    div: ["data-block", "data-folder", "data-embed", "data-label", "data-href", "data-page-id", "data-variant", "data-recipient", "data-count", "id"],
    span: ["data-figure", "id"],
    aside: ["data-callout", "id"],
    figure: ["data-figure-kind", "id"],
    // `open` is deliberately NOT allowed: every question starts closed, so a
    // list of them is a list of questions rather than the whole FAQ shouted at
    // once. The editor shows its own copy expanded so the answer can be typed;
    // that is a node view, not what gets stored.
    details: ["data-faq", "id"],
    summary: ["id"],
  },
  transformTags: {
    // Only an OUTBOUND link gets the hardening. An internal one is the Society
    // linking to itself; `isInternalHref` is the same test the editor's toolbar
    // uses to tell the two apart, so a link cannot be internal in the admin and
    // external here.
    //
    // 🛑 `data-page-id` COUNTS, AND THE HREF ALONE CANNOT ANSWER THIS. A page
    // link is stored as `<a href="#" data-page-id="…">` — the id is the target
    // and the href is a placeholder the renderer fills in. `isInternalHref("#")`
    // is false, so asking the href alone would stamp the most internal link
    // there is with `nofollow ugc`.
    a: (tagName, attribs) => ({
      tagName,
      attribs: isPageLinkHref(attribs) || isInternalHref(attribs.href)
        ? attribs
        : { ...attribs, rel: "noopener nofollow ugc" },
    }),
  },
};

/**
 * Sanitise a page block's rich-text HTML. Deliberately WIDER than what the
 * editor can produce: the editor is a locked schema, this is the backstop for
 * what arrives when somebody pastes from Word. Every write of a `richText`
 * block goes through here — the column is rendered with `set:html`, which is a
 * stored-XSS sink.
 */
export function sanitizePageHtml(html: string | null | undefined): string {
  const trimmed = html?.trim();
  if (!trimmed) return "";
  return sanitizeHtml(trimmed, PAGE_OPTIONS).trim();
}

/**
 * A THIRD profile, and the narrowest: rich text where the surrounding record
 * already owns everything that is not words.
 *
 * An event's description is the case it was written for. The event keeps its
 * structured fields — promotional image, speakers, links, attachments — because
 * the platform reuses them in listing cards, the reminder email and exports,
 * so a picture pasted into the description would be a second
 * route to something that already has a field, rendering in a place no card can
 * read. The editor offers no way to make one; this is the backstop for a paste
 * from Word, which brings images, tables and `<div>` scaffolding with it.
 *
 * Narrowed from PAGE_OPTIONS rather than written fresh, so the anchor hardening
 * stays exactly the same rule: an outbound link gets `nofollow ugc`, a link to
 * the Society's own site does not.
 */
const RICH_TEXT_OPTIONS: sanitizeHtml.IOptions = {
  ...PAGE_OPTIONS,
  // The editor's schema, and nothing else.
  //
  // 🛑 h4 AND h5, NOT h2/h3, and this list is the other half of the editor's
  // `heading: { levels: [4, 5] }` — the two have to agree or a paste from a
  // website page brings an h2 the sanitiser then deletes on save, in silence.
  // The levels are 4 and 5 because this text is printed UNDER a section heading
  // on the event page, which prints them one rank up (h3/h4 under its h2); a
  // stored h2 or h3 would reach that h2's level or above it and read as a new
  // section.
  //
  // No `u` for the reason PAGE_OPTIONS drops it, and no `blockquote` — there is
  // no button for one, so a quote arriving here came from a paste and would
  // render as a pull-quote the writer did not ask for.
  allowedTags: ["p", "br", "h4", "h5", "strong", "b", "em", "i", "ul", "ol", "li", "a"],
  // 🛑 REPLACED WHOLESALE, NOT SPREAD. Inheriting PAGE_OPTIONS' map would carry
  // `"*": ["id"]` and the `data-block` placeholders — attributes for elements
  // this list does not allow, on a surface with no renderer to resolve them.
  allowedAttributes: { a: ["href", "title", "rel"] },
};

/**
 * Sanitise rich text from the restricted editor (the event description). Every
 * write goes through here, because the value is rendered with `set:html`.
 * Null/empty → "".
 */
export function sanitizeRichTextHtml(html: string | null | undefined): string {
  const trimmed = html?.trim();
  if (!trimmed) return "";
  return sanitizeHtml(trimmed, RICH_TEXT_OPTIONS).trim();
}
