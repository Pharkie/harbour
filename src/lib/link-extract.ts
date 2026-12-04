import { attr, decodeAttr } from "./page-body.js";
import { isUuid } from "./site-blocks.js";

/**
 * Pulling links out of the Society's editable content — pure, so every shape can be
 * unit-tested without a database.
 *
 * Content is stored in four different ways across this codebase, and none of
 * them is "a list of links": sanitised HTML with a custom marker for internal
 * pages, a retired JSON block list, plain text that predates the editor, and
 * typed JSON objects with URL fields. The scan is only as good as the worst of
 * those, so each has its own reader here and its own test.
 *
 * 🛑 THE LEGACY PLAIN TEXT IS THE ONE THAT WOULD HAVE BEEN MISSED. 149 event
 * descriptions imported from WordPress contain no `<a>` at all — the URLs in
 * them are bare, typed into a paragraph. An extractor that only looked for
 * anchors would have reported "no links on this event" for every one of them
 * and been wrong 149 times without ever failing.
 */

// ── What comes out ───────────────────────────────────────────────────────────

/**
 * How a link points at its target, which decides how it gets CHECKED.
 *
 * - `external` — an absolute http(s) address. Fetched.
 * - `page` — the editor's internal link, `data-page-id="<uuid>"`. Never
 *   fetched: it is resolved against `site_pages`, and it is broken exactly when
 *   the target is missing or unpublished. Fetching it would be Harbour asking
 *   Harbour a question it can answer from its own tables.
 * - `path` — a root-relative address somebody typed (`/find-a-therapist`).
 *   Resolved against the code routes and the page slugs, not fetched, for the
 *   same reason.
 */
export type LinkKind = "external" | "page" | "path";

/**
 * One link, as found.
 *
 * `key` is what identifies the TARGET across the whole site — the same external
 * URL on nine pages is one thing to check and one thing to mark, which is the
 * whole reason marks live on the target rather than on the occurrence. For a
 * page link it is `page:<uuid>`, which is stable while the page's slug is not.
 */
export type ExtractedLink = {
  kind: LinkKind;
  /** The canonical target key: the URL, `page:<uuid>`, or the normalised path. */
  key: string;
  /** Where in the source this was: "Body", "Button", "Abstract", "Links". */
  context: string;
  /** The words the reader clicks, or the button's label. Trimmed and capped. */
  excerpt: string;
};

export const pageKey = (pageId: string): string => `page:${pageId}`;
export const pageIdFromKey = (key: string): string | null => (key.startsWith("page:") ? (key.slice(5) || null) : null);

/** How much anchor text is kept. Enough to find the sentence on the page,
 *  short enough that a row stays one line. */
const EXCERPT_MAX = 80;

/** Anchor text with its markup and whitespace taken out. */
export function linkText(html: string): string {
  const text = html
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > EXCERPT_MAX ? `${text.slice(0, EXCERPT_MAX - 1)}…` : text;
}

// ── What counts as a link at all ─────────────────────────────────────────────

/**
 * Classify an href, or refuse it.
 *
 * 🛑 `mailto:` AND `tel:` ARE DROPPED, not recorded as unchecked. There is no
 * request that proves an address accepts mail — a working mailbox and a
 * misspelt one both resolve to a hostname that answers — so a "mailto" row
 * could only ever say "not checked", for ever, on every page. A permanent row
 * that can never change is furniture, and the office would learn to scroll past
 * the section it lives in.
 *
 * `#anchor` is dropped for the same reason at one remove: an in-page fragment
 * is checkable only against the page it is on, which is a different report
 * (and, on a site whose headings carry no ids, a report with nothing in it).
 *
 * Protocol-relative `//host` is NOT internal — `isSafeLinkUrl` in
 * lib/site-blocks.ts already refuses it in the places it can — and if one
 * reaches here it is treated as external, because that is where it goes.
 */
export function classifyHref(href: string): { kind: LinkKind; key: string } | null {
  const raw = href.trim();
  if (!raw) return null;
  if (/^(mailto:|tel:|sms:|javascript:|data:)/i.test(raw)) return null;
  if (raw.startsWith("#")) return null;
  if (/^\/\//.test(raw)) return { kind: "external", key: `https:${raw}` };
  if (raw.startsWith("/")) return { kind: "path", key: normalisePath(raw) };
  if (/^https?:\/\//i.test(raw)) return { kind: "external", key: normaliseUrl(raw) };
  // Anything else — a bare "example.com", a relative "about.html", a scheme we
  // do not know. Not fetchable as written and not resolvable as a path.
  return null;
}

/**
 * One spelling per address, so nine pages linking to the same place are one row.
 *
 * Deliberately shallow: the host is lowercased (hostnames are case-insensitive
 * and `Example.com` is the same server), a default port is dropped, and a
 * fragment goes because a server never sees it. The PATH keeps its case and its
 * query, because plenty of servers care about both and treating
 * `/Docs` as `/docs` would merge two links that answer differently.
 */
export function normaliseUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    u.hostname = u.hostname.toLowerCase();
    if ((u.protocol === "http:" && u.port === "80") || (u.protocol === "https:" && u.port === "443")) u.port = "";
    return u.toString();
  } catch {
    return url.trim();
  }
}

/** A root-relative address with its fragment and trailing slash gone, so
 *  `/about/` and `/about#team` are the one page they are. */
export function normalisePath(path: string): string {
  const [beforeHash = ""] = path.split("#");
  const trimmed = beforeHash.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

// ── HTML ─────────────────────────────────────────────────────────────────────

/** Anchors cannot nest, so one non-greedy pass is complete. The HTML has been
 *  through `sanitizePageHtml`, so the attribute set is the sanitiser's. */
const ANCHOR = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
const IMAGE = /<img\b([^>]*)>/gi;
/** The editor's button, stored as an empty div carrying its own attributes.
 *  Same element lib/page-body.ts renders; its `attr`/`decodeAttr` are imported
 *  rather than re-written. */
const BUTTON_BLOCK = /<div\b([^>]*\bdata-block="button"[^>]*)><\/div>/gi;

/**
 * Every link in one HTML body.
 *
 * The internal marker wins over the href, and that ordering is the point: a
 * stored internal link is `<a href="#" data-page-id="<uuid>">` — the href is a
 * placeholder that gets swapped for the real address at render time
 * (`withLiveLinks`, lib/site-blocks.ts). Reading the href would find `#` and
 * conclude there was no link at all.
 *
 * 🛑 AND A MARKER THAT IS NOT A UUID (`page:<slug>`, say) IS REPORTED AS
 * BROKEN, which is not a false positive: it leaves the href as `#` for ever.
 * `withLiveLinks` ignores anything that is not 36 characters, so the link goes
 * nowhere and never 404s — a dead link that does not announce itself, which is
 * the only kind this report can find and nothing else can.
 */
export function linksInHtml(html: string, context: string): ExtractedLink[] {
  if (!html) return [];
  const out: ExtractedLink[] = [];

  for (const m of html.matchAll(ANCHOR)) {
    const tag = m[1] ?? "";
    const inner = m[2] ?? "";
    const excerpt = linkText(inner);
    const marker = attr(tag, "data-page-id");
    if (marker) {
      out.push(internalFromMarker(decodeAttr(marker), context, excerpt));
      continue;
    }
    const href = attr(tag, "href");
    if (!href) continue;
    const target = classifyHref(decodeAttr(href));
    if (target) out.push({ ...target, context, excerpt });
  }

  for (const m of html.matchAll(BUTTON_BLOCK)) {
    const tag = m[1] ?? "";
    const label = linkText(decodeAttr(attr(tag, "data-label") ?? ""));
    const marker = attr(tag, "data-page-id");
    if (marker) {
      out.push(internalFromMarker(decodeAttr(marker), `${context} · button`, label));
      continue;
    }
    const href = attr(tag, "data-href");
    if (!href) continue;
    const target = classifyHref(decodeAttr(href));
    if (target) out.push({ ...target, context: `${context} · button`, excerpt: label });
  }

  // An external image is a link like any other: when it stops answering, the
  // page has a hole in it. An internal `/api/site-files/…` src is a stored file
  // rather than a link — that is a storage-integrity question, and a different
  // report — so only absolute addresses are taken.
  for (const m of html.matchAll(IMAGE)) {
    const tag = m[1] ?? "";
    const src = attr(tag, "src");
    if (!src) continue;
    const decoded = decodeAttr(src);
    if (!/^https?:\/\//i.test(decoded)) continue;
    out.push({ kind: "external", key: normaliseUrl(decoded), context: `${context} · image`, excerpt: linkText(decodeAttr(attr(tag, "alt") ?? "")) });
  }

  return out;
}

/** A `data-page-id` value, which is a uuid on a live row and `page:<slug>` on
 *  one the importer never finished. Both are internal links; only the first can
 *  ever resolve. */
function internalFromMarker(marker: string, context: string, excerpt: string): ExtractedLink {
  return { kind: "page", key: pageKey(marker), context, excerpt };
}

/** Is this page-link key one that could ever resolve? A slug marker cannot. */
export const isResolvablePageKey = (key: string): boolean => {
  const id = pageIdFromKey(key);
  return id != null && isUuid(id);
};

// ── Plain text ───────────────────────────────────────────────────────────────

/**
 * Bare URLs in prose.
 *
 * The trailing-punctuation trim is what stops "see https://example.org." from
 * being reported as a broken link to `https://example.org.` — a real host with
 * a real trailing dot, which resolves differently and answers nothing. Closing
 * brackets go the same way, and only when unbalanced, so a genuine
 * `https://en.wikipedia.org/wiki/Dasein_(philosophy)` keeps its parenthesis.
 */
const BARE_URL = /https?:\/\/[^\s<>"'`]+/gi;

export function linksInText(text: string, context: string): ExtractedLink[] {
  if (!text) return [];
  const out: ExtractedLink[] = [];
  for (const m of text.matchAll(BARE_URL)) {
    const trimmed = trimTrailingPunctuation(m[0]);
    if (!trimmed) continue;
    out.push({ kind: "external", key: normaliseUrl(trimmed), context, excerpt: trimmed.length > EXCERPT_MAX ? `${trimmed.slice(0, EXCERPT_MAX - 1)}…` : trimmed });
  }
  return out;
}

export function trimTrailingPunctuation(url: string): string {
  let out = url;
  for (;;) {
    const last = out.at(-1);
    if (!last) return out;
    if (".,;:!?".includes(last)) {
      out = out.slice(0, -1);
      continue;
    }
    // A closing bracket is part of the address when its opener is in there too,
    // so it is dropped only when it is UNBALANCED — strictly more closers than
    // openers. `<=` here (the first spelling, caught by this file's own test)
    // stripped the bracket off
    // `https://en.wikipedia.org/wiki/Dasein_(philosophy)`, which is a real
    // address and a real citation, and turned a working link into a 404.
    if (last === ")" && countOf(out, "(") < countOf(out, ")")) {
      out = out.slice(0, -1);
      continue;
    }
    if (last === "]" && countOf(out, "[") < countOf(out, "]")) {
      out = out.slice(0, -1);
      continue;
    }
    return out;
  }
}

const countOf = (s: string, ch: string): number => s.split(ch).length - 1;

/**
 * Content that may be either, told apart the way the renderer tells them apart.
 *
 * `isRichDescription` (lib/event-description.ts) is the discriminator the public
 * event page already uses, imported rather than guessed at: an event's
 * `description` column holds editor HTML for anything written in Harbour and
 * bare WordPress text for the 149 rows that came across at migration. Getting
 * this wrong in either direction loses links — an anchor read as plain text
 * finds the href inside the markup as a bare URL and reports the same link
 * twice, and plain text read as HTML finds nothing.
 */
export function linksInMixed(stored: string | null | undefined, isRich: boolean, context: string): ExtractedLink[] {
  if (!stored) return [];
  return isRich ? linksInHtml(stored, context) : linksInText(stored, context);
}

// ── Tidying up ───────────────────────────────────────────────────────────────

/**
 * One row per (target, context) within a single source.
 *
 * A page that links to the Society's constitution four times in one body is one
 * thing to fix, not four rows, and the first anchor's words are the useful
 * ones. Deduped per source rather than globally, because the same URL on the
 * homepage and on a policy page genuinely is two places to change.
 */
export function dedupe(links: ExtractedLink[]): ExtractedLink[] {
  const seen = new Map<string, ExtractedLink>();
  for (const l of links) {
    const k = `${l.kind}\u0000${l.key}\u0000${l.context}`;
    if (!seen.has(k)) seen.set(k, l);
  }
  return [...seen.values()];
}
