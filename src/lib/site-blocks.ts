// The vocabulary of an editable page: the whole-page content payload, the
// placeholders its body may hold (embeds, buttons, document lists), and the
// states a page can be in. Client-safe and PURE (no db, no env, no sanitiser) —
// the admin bundle imports this directly, the service re-uses the same
// definitions, and neither hand-copies the other (docs/conventions.md, "Shared
// vocabulary lives in client-safe lib/").

import { UUID_RE } from "./ids.js";
import { BURSARY_NAME, ORG_NAME } from "./org.js";
import { isPageDate } from "./page-date.js";
import { isSameSitePath } from "./safe-redirect.js";

/** The three lists the governance pages show. */
export const DOCUMENT_CATEGORIES = ["policy", "form", "accounts"] as const;
export type DocumentCategory = (typeof DOCUMENT_CATEGORIES)[number];

export const DOCUMENT_CATEGORY_LABELS: Record<DocumentCategory, string> = {
  policy: "Policies",
  form: "Member forms",
  accounts: "Annual accounts",
};

/**
 * The machinery a content page may embed. A FIXED, SHORT list, chosen from a
 * dropdown with no configuration: the moment an embed takes options it is a
 * developer feature wearing an editor's clothes.
 */
export const EMBED_KINDS = ["donate-general", "donate-bursary", "contact-form", "mailing-list", "upcoming-events", "society-facts"] as const;
export type EmbedKind = (typeof EMBED_KINDS)[number];

/**
 * 🛑 A FORM IS NOT A LIST. The insert menu splits by what the reader is doing:
 * a FORM asks the visitor for something (money, an email address); a LIST
 * shows them something the site already knows. One mixed dropdown makes the
 * editor read every option to learn which kind of thing they are picking.
 */
export const EMBED_GROUPS: { label: string; kinds: readonly EmbedKind[] }[] = [
  { label: "Forms", kinds: ["donate-general", "donate-bursary", "contact-form", "mailing-list"] },
  { label: "Lists and facts", kinds: ["upcoming-events", "society-facts"] },
];

export const EMBED_LABELS: Record<EmbedKind, string> = {
  // The FUND is part of which embed this is, not a setting on it. A donation
  // form still takes one dropdown choice, and /donate and /bursary stay two
  // different things rather than one thing with a switch — the fund is never a
  // question put to the donor (see DonateForm.astro).
  "donate-general": "Donation form (the Society)",
  "donate-bursary": `Donation form (${BURSARY_NAME})`,
  "mailing-list": "Mailing list signup",
  // The topics and where each one is routed stay in code (lib/contact-topics.ts).
  "contact-form": "Contact form",
  "upcoming-events": "The next few events",
  // 🛑 The FACTS PANEL is an embed rather than typed because it is data,
  // not prose: one row is a live count of active members, and the rest is
  // wording to keep exact. The register row says "members who choose to be
  // listed publicly" because the Society awards no accreditation and the data
  // does not support a UKCP registration claim. It carries the charity number
  // and the journal line on the page a stranger reads to decide whether the
  // Society is real.
  "society-facts": "Society facts (founded, members, charity number)",
};

/**
 * TWO BUTTON STYLES, AND THERE WILL NOT BE A THIRD.
 *
 * The Society chooses a MEANING and not an appearance: primary is the one thing
 * this page wants you to do, secondary is the alternative beside it. The
 * colours, sizes and hover states stay in `.btn` where the design system can
 * change them everywhere at once. A palette of styles here would be
 * decoration soup, which docs/copy-style.md forbids — and the page has no
 * third kind of intention to express.
 */
export const BUTTON_VARIANTS = ["primary", "secondary"] as const;
export type ButtonVariant = (typeof BUTTON_VARIANTS)[number];

export const BUTTON_VARIANT_LABELS: Record<ButtonVariant, string> = {
  primary: "Main action",
  secondary: "Secondary",
};

/**
 * WHAT MAY BE UPLOADED, in one place, because the admin has to state the limit
 * and the service has to enforce it — and a screen that promises 25 MB while
 * the server refuses at 15 is worse than no promise at all. `lib/` because the
 * admin bundle cannot import a service.
 *
 * JPEG and PNG, and nothing else, because that is what the encoder can read:
 * `services/image.ts` runs every upload through Jimp, whose installed format
 * plugins are bmp, gif, jpeg, png and tiff. Offering WebP or AVIF would accept
 * a perfectly good file and then refuse it as unreadable.
 *
 * GIF decodes but is not here either: the re-encode flattens it to a single
 * frame, so an animation would be silently destroyed rather than refused.
 *
 * Adding a format means adding a Jimp plugin AND changing this list. Refusing
 * a file honestly is better than promising and failing.
 */
export const IMAGE_TYPES = ["image/jpeg", "image/png"] as const;

/** Every upload is re-encoded to at most 1600px wide, so anything past this is
 *  a camera original doing no work on a web page. Generous for a phone photo. */
export const IMAGE_MAX_BYTES = 15 * 1024 * 1024;

/**
 * And a cap on PIXELS, which is the one that actually bounds the decode. A
 * 1 MB PNG can be 30,000 × 30,000, and an image library allocates four bytes
 * per pixel before anything can refuse it. 50 megapixels is far above any
 * camera the Society will use and far below what hurts.
 */
export const IMAGE_MAX_PIXELS = 50_000_000;

/**
 * What the Society actually publishes, read off lib/site-documents.ts: PDFs, a
 * .doc, and two .xlsx accounts. Refusing the last two would refuse files that
 * are on the live site today.
 */
export const DOCUMENT_TYPES: Record<string, string> = {
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  // A CSV is a spreadsheet the Society might publish.
  "text/csv": "csv",
};

/**
 * A scanned policy can be big; a 2 GB video is not a document.
 *
 * 🛑 30, not 25, AND THE REASON IS A REAL FILE. The newsletter's April 2019 issue
 * is 26.0 MB, the largest thing the Society publishes, and the archive keeps
 * originals rather than dropping or re-compressing an issue.
 *
 * The Society's own upload shares the cap: one that admits a file the import put
 * in, but rejects the same file as a replacement on the Files screen, is a
 * trap that only shows itself years later.
 */
export const DOCUMENT_MAX_BYTES = 30 * 1024 * 1024;

/** What the file picker offers, and what the screen says it accepts. */
export const IMAGE_ACCEPT = ".jpg,.jpeg,.png";
export const DOCUMENT_ACCEPT = Object.values(DOCUMENT_TYPES)
  .map((ext) => `.${ext}`)
  .join(",");
/** 🛑 DERIVED, NOT RESTATED. These two sentences are the promise the comment
 *  above warns about; typing the number again is how a screen comes to offer a
 *  limit the server does not keep. */
const mb = (bytes: number): string => `${Math.round(bytes / 1024 / 1024)} MB`;
export const IMAGE_LIMIT_TEXT = `JPEG or PNG, up to ${mb(IMAGE_MAX_BYTES)}`;
export const DOCUMENT_LIMIT_TEXT = `PDF, Word, Excel or CSV, up to ${mb(DOCUMENT_MAX_BYTES)}`;

/** What the editor writes and the public page renders. */
export type SitePageContent = {
  /** The <title> tag. */
  title: string;
  /** The h1. */
  heading: string;
  /** Meta description for search results, and the line a section page shows
   *  under this page's name. A page is its heading, then its body: there is no
   *  label above the heading and no standfirst between them. */
  description: string;
  /**
   * The day this page is dated, "2026-03-27", shown under its heading and
   * ordering it among the pages beside it. Absent on most pages; see
   * lib/page-date.ts.
   */
  date?: string;
  /**
   * THE PAGE, as one HTML document. This is what the editor edits and what the
   * renderer renders.
   *
   * The things that cannot be text live in here as empty elements carrying a
   * data attribute, resolved at render time — see `page-body.ts`.
   */
  body: string;
  /**
   * NAMED TEXTS, for a page whose layout is code and whose words are not.
   *
   * The homepage is a designed composition with live figures in it: a
   * therapist count, the next event, the current issue. Handing it to the
   * free-form editor would let one afternoon undo the design, and copying its
   * layout into a body would mean inventing placeholders for a hero and a
   * facts row.
   *
   * So it gets FIELDS instead: a fixed set of named strings the layout places,
   * each with a code default it falls back to. The words are the Society's; the
   * shape is not theirs to break. See lib/site-fields.ts.
   */
  fields?: Record<string, string>;
};

/**
 * The Society's name, appended to every browser title. In code, not in a field:
 * the editor owns what the page is called and does not get to break the pattern
 * every other page follows. `parsePageContent` strips it, so a stored title
 * never carries it and cannot carry it twice.
 */
export const TITLE_SUFFIX = ` · ${ORG_NAME}`;

export const EMPTY_PAGE: SitePageContent = { title: "", heading: "", description: "", body: "", fields: {} };

/**
 * An address a button placeholder may put in an href. Root-relative, http(s), or mailto —
 * the same schemes the sanitiser allows in prose, applied to the places it
 * never sees. `//host` is protocol-relative and leaves the site, so it is not
 * "internal" and not allowed here either.
 */
export const isSafeLinkUrl = (url: string): boolean => /^(https?:\/\/|mailto:)/i.test(url) || isSameSitePath(url);

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Coerce untrusted JSON into page content. Never throws; missing fields empty.
 *  A key it does not know is dropped: stored rows still carry an empty
 *  `blocks` list. */
export function parsePageContent(value: unknown): SitePageContent {
  if (!value || typeof value !== "object") return { ...EMPTY_PAGE };
  const v = value as Record<string, unknown>;
  return {
    // The Society's name is appended at render time, so it never belongs in the
    // stored title. Stripped on READ as well as write: a title stored with the
    // suffix baked in would load stripped into the editor, save back, and report
    // an unpublished change nobody had made.
    title: str(v.title).replace(TITLE_SUFFIX, "").trim(),
    heading: str(v.heading),
    description: str(v.description),
    body: str(v.body),
    fields: parseFields(v.fields),
    // 🛑 ONLY WHEN IT IS A REAL DAY, and absent otherwise rather than "". A page
    // with no date has no key, and writing one in here would make its draft and
    // its published copy compare differently the moment one of them is re-saved:
    // "Unpublished changes" nobody made. A cleared date input posts "", which
    // lands here as no date at all.
    ...(isPageDate(v.date) ? { date: v.date } : {}),
  };
}

/** Coerce untrusted JSON into named texts, dropping anything that isn't one. */
export function parseFields(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) out[key] = v;
  }
  return out;
}

/**
 * A page's slug: the public path without a leading or trailing slash.
 * Lower-case, digits, hyphens, and `/` between segments — so
 * "about/publications/journal" is legal and "About/Journal " is not.
 */
const SLUG_SEGMENT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function normaliseSlug(input: string): string {
  return input.trim().replace(/^\/+|\/+$/g, "").toLowerCase();
}

export function isValidSlug(slug: string): boolean {
  if (!slug) return false;
  // Three segments is the deepest the site goes (about/governance/policies);
  // the cap of four is a guard against a pasted URL, not a rule about
  // information architecture.
  const segments = slug.split("/");
  if (segments.length > 4) return false;
  return segments.every((s) => SLUG_SEGMENT.test(s));
}

/**
 * True when the two snapshots differ, i.e. the page has unpublished changes.
 *
 * BOTH SIDES GO THROUGH `parsePageContent`, which writes the keys in a fixed
 * order and fills in the optional ones. A raw stringify compares JSON key ORDER
 * as well as content, so a page whose editor built the object in a different
 * order from the stored one would report "Unpublished changes" on load.
 */
export function hasUnpublishedChanges(draft: SitePageContent, published: SitePageContent | null): boolean {
  if (!published) return true;
  return JSON.stringify(parsePageContent(draft)) !== JSON.stringify(parsePageContent(published));
}

/**
 * The four states a page can be in, and there are exactly four.
 *
 *   draft      never been on the site. Only staff have ever seen it.
 *   published  on the site, and what is on the site is what is in the editor.
 *   changed    on the site, but the editor holds newer text nobody has seen.
 *   offline    was on the site and has been taken off. The text is still here.
 *
 * `offline` is distinct from `draft` deliberately: "we took this down" and "we
 * never put it up" are different facts about a page, and only one of them is
 * somebody's decision to explain.
 */
export type PageStatus = "draft" | "published" | "changed" | "offline";

/**
 * 🛑 ONE WORD FOR ONE STATE, AND THE WORD IS THE VERB'S. A page is Published
 * or Unpublished, because the two controls that decide it say Publish and
 * Unpublish — and a page that has never been up and a page that has been taken
 * down read the same on the pill, since the difference is a fact about the
 * past and the pill is a fact about the site. The distinction survives in
 * `PageStatus` for the code that needs it (a version history, an audit line);
 * it is not four words on a screen.
 */
export const PAGE_STATUS_LABELS: Record<PageStatus, string> = {
  draft: "Unpublished",
  published: "Published",
  changed: "Unpublished changes",
  offline: "Unpublished",
};

/**
 * Which words Publish puts on the site. `"draft"` is the page editor's: the
 * words in the editor. `"last-published"` is a row's on the Pages screen, which
 * shows no words: a page taken off and put back comes back as it was, and one
 * that was never on the site has only its draft.
 */
export const PUBLISH_FROM = ["draft", "last-published"] as const;
export type PublishFrom = (typeof PUBLISH_FROM)[number];

/**
 * The two verbs every row on the Pages screen has, and the whole site's
 * version of the same pair.
 *
 * 🛑 FIND A THERAPIST, EVENTS AND THE JOURNAL SAY PUBLISH AND UNPUBLISH TOO,
 * and mean that the section's addresses stop answering: one pair of words for
 * one question about one column of rows. So does the whole site, in the danger
 * zone; "the whole site" says it is not a page.
 *
 * 🛑 HERE, NOT IN A COMPONENT. The row, the page editor and the danger zone all
 * draw these, and a copy in each drifts into three phrasings of one idea.
 */
export const PAGE_PUBLISH_LABEL = "Publish";
export const PAGE_UNPUBLISH_LABEL = "Unpublish";
export const SITE_UNPUBLISH_LABEL = "Unpublish the whole site";

/** Is this page on the public site? The two live states are `published` and
 *  `changed` — a page with unpublished edits is still a page a visitor can
 *  read. */
export const isOnSite = (status: PageStatus): boolean => status === "published" || status === "changed";

/**
 * The house pill (`.tag`, src/styles/global.css) each state wears.
 *
 * 🛑 ONE MAP, BECAUSE THE LIST AND THE EDITOR BOTH DRAW IT. Every status in
 * the admin is a pill; a coloured word in a column of grey words reads as a
 * stray link rather than a state.
 *
 * 🛑 THE TWO UNPUBLISHED STATES WEAR ONE PILL, because they wear one word, and
 * a second colour would insist on a difference the word has dropped. Neutral
 * rather than coral: a page nobody has published yet is a state, not a fault.
 * A section that is off wears this pill too.
 */
export const PAGE_STATUS_TAG: Record<PageStatus, string> = {
  draft: "tag",
  published: "tag tag-good",
  changed: "tag tag-warn",
  offline: "tag",
};

export function pageStatus(draft: SitePageContent, published: SitePageContent | null, everPublished = false): PageStatus {
  if (published) return hasUnpublishedChanges(draft, published) ? "changed" : "published";
  return everPublished ? "offline" : "draft";
}

export function browserTitle(content: Pick<SitePageContent, "title" | "heading">): string {
  const own = (content.title || content.heading).replace(TITLE_SUFFIX, "").trim();
  return own ? `${own}${TITLE_SUFFIX}` : ORG_NAME;
}

/** A uuid-shaped string. Used to refuse a malformed id BEFORE it reaches Postgres,
 *  which answers `where id = 'abc'` with an error, not an empty row — so a
 *  public page carrying a mistyped id would return 500 instead of 404. */
export const isUuid = (v: string | null | undefined): v is string => !!v && UUID_RE.test(v);

const INTERNAL_ANCHOR = /<a\b[^>]*\bdata-page-id="([0-9a-fA-F-]{36})"[^>]*>([\s\S]*?)<\/a>/g;

/**
 * 🛑 A PARAGRAPH THAT IS NOTHING BUT A DEAD LINK GOES WITH IT.
 *
 * Unlinking keeps the sentence, which is right inside running prose — "see our
 * guidance" reads perfectly well without the link. It is wrong when the whole
 * paragraph WAS the link: a call to action such as "Read the Society's history"
 * pointing at a hidden page would render as plain grey text between working
 * links, an instruction to click something that is not there.
 *
 * A `<p>` only, and only when the anchor is its ENTIRE content. A list item is
 * a list of things and losing one silently changes what the list says.
 */
const DEAD_ONLY_PARAGRAPH = /<p\b[^>]*>\s*<a\b[^>]*\bdata-page-id="([0-9a-fA-F-]{36})"[^>]*>[\s\S]*?<\/a>\s*<\/p>/g;

/**
 * Point every inline internal link at its target's CURRENT address, and UNLINK
 * the ones whose target is gone.
 *
 * Pure, and in `lib/` rather than inside the .astro component, so it can be
 * tested: the whole "links follow pages" claim rests on it, and a function
 * declared in an Astro frontmatter cannot be imported.
 *
 * It fails closed: an anchor whose id no longer resolves would otherwise keep
 * the address it was written with and send a visitor to a 404. Unlinking keeps
 * the sentence and loses only the link.
 *
 * Narrow by construction: anchors cannot nest, and callers pass HTML that has
 * just been through the sanitiser.
 */
export function withLiveLinks(html: string, targets: Map<string, { slug: string }>): string {
  return html
    .replace(DEAD_ONLY_PARAGRAPH, (whole, id: string) => (targets.get(id) ? whole : ""))
    .replace(INTERNAL_ANCHOR, (whole, id: string, text: string) => {
      const target = targets.get(id);
      if (!target) return text;
      return whole.replace(/href="[^"]*"/, `href="/${target.slug}"`);
    });
}

/** Every page id an inline internal link in this HTML points at. */
export function inlineLinkIds(html: string): string[] {
  return [...html.matchAll(/data-page-id="([0-9a-fA-F-]{36})"/g)].map((m) => m[1]!).filter(isUuid);
}

/**
 * Let a wide table scroll on a phone without `display:block` on the <table>,
 * which would take its semantics with it — a screen reader stops announcing
 * rows and headers entirely.
 */
export const scrollableTables = (html: string): string =>
  html.replace(/<table\b/g, '<div class="prose-table"><table').replace(/<\/table>/g, "</table></div>");

/**
 * A paragraph that is only a link ("Read about the existential approach") is a
 * control, not a word in a sentence, so it takes `.pm-control`: 44px with a
 * finger, its drawn size with a mouse (src/styles/global.css). A link with
 * other words beside it is left alone.
 */
export const standaloneLinks = (html: string): string =>
  html.replace(/<p>(\s*)<a\b([^>]*)>((?:(?!<\/?a\b|<\/p>)[\s\S])*)<\/a>(\s*)<\/p>/g, (_whole, before: string, attrs: string, inner: string, after: string) => {
    const withClass = /\bclass="/.test(attrs) ? attrs.replace(/\bclass="/, 'class="pm-control ') : `${attrs} class="pm-control"`;
    return `<p>${before}<a${withClass}>${inner}</a>${after}</p>`;
  });
