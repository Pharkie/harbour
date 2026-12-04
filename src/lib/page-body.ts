import { isRecipientKey, type RecipientKey } from "./contact-topics.js";
import { BUTTON_VARIANTS, EMBED_KINDS, isSafeLinkUrl, isUuid, type ButtonVariant, type EmbedKind } from "./site-blocks.js";

/**
 * A page is ONE HTML body. This splits it into what the renderer can hand to
 * `set:html` and what it has to render as a component.
 *
 * Why split rather than string-replace: a documents list is a live query and a
 * donation form is an interactive island. Neither is HTML we can paste in — the
 * form has client behaviour and the list has to be fetched. So the body is cut
 * at its placeholders and the pieces are rendered in order.
 *
 * A live FIGURE is different and is not a segment: it resolves to a number, so
 * `withLiveFigures` substitutes it into the HTML before any of this runs.
 *
 * Only what CANNOT be text is a placed object: headings and paragraphs are the
 * rich-text editor's own, not separate records.
 */

export type PageSegment =
  | { kind: "html"; html: string }
  /**
   * A live list of everything in one FOLDER.
   *
   * 🛑 By folder ID, not by name. Folders are rows the Society creates and renames,
   * so storing the name would mean renaming "Policies" silently breaks every
   * page that lists it — the same lesson `data-page-id` taught for links: store
   * the id, resolve at render time.
   */
  | { kind: "documents"; folderId: string }
  | { kind: "embed"; embed: EmbedKind }
  /**
   * A CALL TO ACTION: a label, somewhere to go, and one of two styles.
   *
   * 🛑 IT IS A PLACEHOLDER RATHER THAN AN `<a class="btn">`, because the
   * sanitiser drops `class` outright and always will — that is what keeps a
   * page from acquiring its own appearance. So the button's look cannot travel
   * in the body; only the fact that it IS a button can, and the renderer
   * supplies the design.
   *
   * `pageId` is the internal-link mechanism the prose links already use: an
   * internal button stores the page's id and the renderer resolves the address,
   * so the button follows its target when the page moves.
   */
  | { kind: "button"; label: string; href: string; pageId: string | null; variant: ButtonVariant }
  /**
   * "Send us a message" — a contact form on any page, addressed to one role
   * mailbox. The ADDRESS IS NEVER IN THE BODY: the placeholder stores a
   * recipient key and the server resolves it when the message is relayed, so a
   * page cannot leak a Society mailbox to an address harvester.
   */
  | { kind: "contact"; recipient: RecipientKey }
  /** The next few events as cards, with their promotional pictures. */
  | { kind: "events"; count: number }
  /**
   * THE PAGES UNDER THIS ONE, read live out of the navigation tree.
   *
   * 🛑 IT CARRIES NO CONFIGURATION AT ALL, and that is the whole point. A hub
   * page that typed its own list of children would drift from the rail beside
   * it, which draws from `site_nav_entries` (docs/site-navigation.md, row 43 and
   * decision 9). Anything this block could be configured with would be a second
   * copy of the navigation. The page it is ON is the question; the tree is the
   * answer.
   */
  | { kind: "sectionPages" };

/** The live values a page body can quote. Small and named on purpose. */
export const FIGURE_KINDS = ["listedTherapists", "activeMembers"] as const;
export type FigureKind = (typeof FIGURE_KINDS)[number];

export const FIGURE_LABELS: Record<FigureKind, string> = {
  listedTherapists: "Listed therapists",
  activeMembers: "Members",
};

const isFigureKind = (v: string): v is FigureKind => (FIGURE_KINDS as readonly string[]).includes(v);
const isEmbed = (v: string): v is EmbedKind => (EMBED_KINDS as readonly string[]).includes(v);

/** A whole placeholder element, opening tag to closing tag. */
const PLACEHOLDER = /<div\b[^>]*\bdata-block="(documents|embed|button|contact|events|section-pages)"[^>]*><\/div>/g;
/** One attribute of an opening tag, raw. Exported for lib/link-extract.ts,
 *  which reads the same placeholder markup this file renders — a second regex
 *  over the same attributes is a second thing to keep in step. */
export const attr = (tag: string, name: string): string | null => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? null;

/**
 * An attribute value, as text.
 *
 * 🛑 A LABEL IS PROSE AND PROSE HAS AMPERSANDS IN IT. "Events & training" is
 * stored as `data-label="Events &amp; training"` — sanitize-html escapes `&`,
 * `<`, `>` and `"` when it re-serialises an attribute — and handing that
 * straight to a template would print the entity on the page. Only those four
 * plus `&#39;` can occur, because only the sanitiser writes these attributes,
 * so this is the complete list rather than a partial HTML decoder.
 *
 * `&amp;` LAST is not a detail: decoding it first would turn `&amp;lt;` — the
 * escaping of a literal "&lt;" somebody typed — into a `<`.
 */
export const decodeAttr = (v: string): string =>
  v
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

/** How many events a teaser shows. Three by default; the range is what still
 *  looks like a row of cards rather than a listing. */
export const TEASER_MIN = 1;
export const TEASER_MAX = 6;
export const TEASER_DEFAULT = 3;

/** Clamp an untrusted count to something that can be rendered. A body can carry
 *  anything — a hand-edited export, an older shape — and `data-count="500"`
 *  must not become five hundred database rows on a public page. */
export const teaserCount = (raw: string | null): number => {
  const n = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(n)) return TEASER_DEFAULT;
  return Math.min(TEASER_MAX, Math.max(TEASER_MIN, n));
};

/**
 * Substitute live figures into the body.
 *
 * 🛑 An UNKNOWN figure renders as nothing, not as its own markup. The span is
 * empty in the stored HTML, so a kind this code does not publish would
 * otherwise leave an invisible gap mid-sentence — "We list  therapists" — which
 * reads as a typo rather than a missing value. Dropping the element entirely at
 * least makes the sentence's own grammar the clue.
 */
export function withLiveFigures(html: string, values: Partial<Record<FigureKind, number>>): string {
  return html.replace(/<span\b[^>]*\bdata-figure="([^"]*)"[^>]*><\/span>/g, (_whole, kind: string) => {
    if (!isFigureKind(kind)) return "";
    const v = values[kind];
    return v === undefined ? "" : String(v);
  });
}

/**
 * Cut the body at its placeholders. HTML either side is returned verbatim, for
 * `set:html`; the placeholders become typed segments the renderer can switch on.
 *
 * A placeholder whose attribute is not one we recognise is DROPPED rather than
 * passed through: an unresolved `<div data-block="…">` renders as a blank gap
 * on the public site and says nothing about why.
 */
export function splitPageBody(html: string): PageSegment[] {
  const out: PageSegment[] = [];
  let last = 0;
  const push = (h: string) => {
    if (h.trim()) out.push({ kind: "html", html: h });
  };
  for (const m of html.matchAll(PLACEHOLDER)) {
    push(html.slice(last, m.index));
    last = m.index + m[0].length;
    const tag = m[0];
    if (m[1] === "documents") {
      // A folder id, and it must LOOK like one. Anything else renders nothing:
      // a page visibly missing its list beats one quietly listing the wrong
      // folder.
      const folderId = attr(tag, "data-folder");
      if (folderId && isUuid(folderId)) out.push({ kind: "documents", folderId });
    } else if (m[1] === "button") {
      const label = decodeAttr(attr(tag, "data-label") ?? "").trim();
      const pageId = attr(tag, "data-page-id");
      const href = decodeAttr(attr(tag, "data-href") ?? "").trim();
      // 🛑 THE ADDRESS NEVER MEETS THE SANITISER. It is an attribute the
      // RENDERER writes into an href, not markup the sanitiser cleans, so
      // `javascript:` in a button would reach a live page. An unsafe address
      // makes the whole button vanish rather than becoming a dead control that
      // looks live.
      const linked = isUuid(pageId) ? true : isSafeLinkUrl(href);
      const variant = BUTTON_VARIANTS.find((v) => v === attr(tag, "data-variant")) ?? "primary";
      // A button with no words is a coloured rectangle. Nothing is better.
      if (label && linked) out.push({ kind: "button", label, href: isSafeLinkUrl(href) ? href : "", pageId: isUuid(pageId) ? pageId : null, variant });
    } else if (m[1] === "contact") {
      // An unknown recipient is DROPPED, never defaulted to the office: a
      // message silently going somewhere other than the page says would be
      // worse than a page visibly missing its form.
      const recipient = attr(tag, "data-recipient");
      if (isRecipientKey(recipient)) out.push({ kind: "contact", recipient });
    } else if (m[1] === "events") {
      out.push({ kind: "events", count: teaserCount(attr(tag, "data-count")) });
    } else if (m[1] === "section-pages") {
      out.push({ kind: "sectionPages" });
    } else {
      const embed = attr(tag, "data-embed");
      if (embed && isEmbed(embed)) out.push({ kind: "embed", embed });
    }
  }
  push(html.slice(last));
  return out;
}

/** Does this body place the "Pages in this section" block? Asked so a page of
 *  plain prose costs no navigation query at all — the same rule
 *  `bodyFolderIds` follows for a documents list. */
export const bodyListsSectionPages = (html: string): boolean => splitPageBody(html).some((s) => s.kind === "sectionPages");

/** Every folder this body lists, so the page fetches once. */
export const bodyFolderIds = (html: string): string[] => [
  ...new Set(splitPageBody(html).flatMap((s) => (s.kind === "documents" ? [s.folderId] : []))),
];
