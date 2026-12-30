// Journal references as structured data (docs/journal-references.md §1).
// Client-safe vocabulary, and the pure checks the service runs on every write.
// Nothing here is specific to one journal.

export const CITATION_KINDS = [
  "book",
  "edited_book",
  "chapter",
  "article",
  "magazine_article",
  "thesis",
  "report",
  "web_page",
  "film",
  "conference_paper",
  "unpublished",
  "other",
] as const;
export type CitationKind = (typeof CITATION_KINDS)[number];

export const CITATION_FIELDS = [
  "author",
  "year",
  "original_year",
  "title",
  "container",
  "editor",
  "edition",
  "translator",
  "volume",
  "issue",
  "pages",
  "place",
  "publisher",
  "series",
  "doi",
  "url",
  "accessed",
] as const;
export type CitationField = (typeof CITATION_FIELDS)[number];

/** Who set a value: the parser, Crossref, or a person (never overwritten by the parser). */
export const CITATION_SOURCES = ["parser", "crossref", "person"] as const;
export type CitationSource = (typeof CITATION_SOURCES)[number];

const WHOLE_WORKS: readonly CitationKind[] = ["book", "edited_book", "thesis", "report", "web_page", "film"];
const PARTS: readonly CitationKind[] = ["chapter", "article", "magazine_article", "conference_paper", "unpublished"];

/**
 * What is italic and what is quoted is derived from the kind, never stored.
 * A whole work italicises its title; a part quotes its title and italicises its
 * container. `other` and an unclassified (null) kind get no markup.
 */
export function markupFor(kind: string | null | undefined): { italic: "title" | "container" | null; quoted: "title" | null } {
  if (kind && (WHOLE_WORKS as readonly string[]).includes(kind)) return { italic: "title", quoted: null };
  if (kind && (PARTS as readonly string[]).includes(kind)) return { italic: "container", quoted: "title" };
  return { italic: null, quoted: null };
}

/** A slice by Unicode code points (the unit of a span), never `String.slice` (UTF-16 units). */
export function sliceCodePoints(text: string, start: number, end: number): string {
  return Array.from(text).slice(start, end).join("");
}

export type CitationFieldInput = {
  field: string;
  ordinal?: number;
  spanStart: number;
  spanEnd: number;
  value: string;
  source: string;
  confidence?: number | null;
};

const isIn = (list: readonly string[], v: string | null | undefined) => v != null && list.includes(v);

/** Every problem with a reference's fields against its raw text and the vocabularies; empty means fine. */
export function checkCitationFields(rawText: string, fields: readonly CitationFieldInput[], meta?: { kind?: string | null; source?: string | null; confidence?: number | null }): string[] {
  const problems: string[] = [];
  if (meta?.kind != null && !isIn(CITATION_KINDS, meta.kind)) problems.push(`kind "${meta.kind}" is not a known kind`);
  if (meta?.source != null && !isIn(CITATION_SOURCES, meta.source)) problems.push(`source "${meta.source}" is not a known source`);
  if (meta?.confidence != null && !(meta.confidence >= 0 && meta.confidence <= 1)) problems.push(`confidence ${meta.confidence} is not between 0 and 1`);

  const points = Array.from(rawText);
  const seen = new Set<string>();
  for (const f of fields) {
    const ordinal = f.ordinal ?? 0;
    const label = `${f.field}[${ordinal}]`;
    if (!isIn(CITATION_FIELDS, f.field)) problems.push(`${label}: "${f.field}" is not a known field`);
    if (!isIn(CITATION_SOURCES, f.source)) problems.push(`${label}: source "${f.source}" is not a known source`);
    if (f.confidence != null && !(f.confidence >= 0 && f.confidence <= 1)) problems.push(`${label}: confidence ${f.confidence} is not between 0 and 1`);
    if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal > 32767) problems.push(`${label}: ordinal must be a whole number from 0 to 32767`);
    if (seen.has(label)) problems.push(`${label}: given twice`);
    seen.add(label);
    if (!Number.isInteger(f.spanStart) || !Number.isInteger(f.spanEnd) || f.spanStart < 0 || f.spanEnd <= f.spanStart || f.spanEnd > points.length) {
      problems.push(`${label}: span ${f.spanStart}..${f.spanEnd} is not inside the ${points.length} characters of the text`);
    } else if (points.slice(f.spanStart, f.spanEnd).join("") !== f.value) {
      problems.push(`${label}: value "${f.value}" is not the text at its span`);
    }
  }
  return problems;
}

// ─── Rendering (docs/journal-references.md §3) ─────────────────────────────
// The page shows `raw_text` with markup added at the spans and changes no word.
// A reference that is not placed, or whose spans do not hold, is its raw text
// escaped, as before.

export type RenderFieldSpan = { field: string; ordinal?: number; spanStart: number; spanEnd: number; value: string };

export type RenderedReference = {
  /** The HTML to show. Everything from the author is escaped; only `<cite>` is added. */
  html: string;
  /** The plain form: the raw text plus the quote marks the renderer added. */
  plain: string;
  /** Positions (Unicode code points) in `plain` of the quote marks the renderer added. */
  addedQuotes: number[];
  /** True when markup was added; false when this is the raw text, escaped. */
  marked: boolean;
};

const QUOTE_MARKS = new Set(["‘", "’", "“", "”", "'", '"']);
const OPEN_QUOTE = "‘";
const CLOSE_QUOTE = "’";

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function decodeHtml(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|#39);/g, (_m, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e]!);
}

const unmarked = (rawText: string): RenderedReference => ({ html: escapeHtml(rawText), plain: rawText, addedQuotes: [], marked: false });

/**
 * The reference as HTML. On a placed reference the whole-work span (a whole
 * work's title, or a part's container) is wrapped in `<cite>`, and a part's
 * title gets ‘ and ’ unless the text already has a quote mark on both sides of
 * it. Anything doubtful (not placed, no kind, a span that is not the text it
 * names, spans that overlap, or a render that fails its own strip check) is the
 * raw text, escaped.
 */
export function renderReference(rawText: string, ref: { kind?: string | null; placed?: boolean | null; fields?: readonly RenderFieldSpan[] }): RenderedReference {
  if (!ref.placed || !ref.fields?.length) return unmarked(rawText);
  const { italic, quoted } = markupFor(ref.kind);
  if (!italic && !quoted) return unmarked(rawText);
  const points = Array.from(rawText);
  const span = (field: string | null, ordinal = 0) => {
    if (!field) return null;
    const f = ref.fields!.find((x) => x.field === field && (x.ordinal ?? 0) === ordinal);
    if (!f) return null;
    const ok = Number.isInteger(f.spanStart) && Number.isInteger(f.spanEnd) && f.spanStart >= 0 && f.spanEnd > f.spanStart && f.spanEnd <= points.length && points.slice(f.spanStart, f.spanEnd).join("") === f.value;
    return ok ? { start: f.spanStart, end: f.spanEnd } : null;
  };
  const cite = span(italic);
  const quote = span(quoted);
  if (!cite && !quote) return unmarked(rawText);
  if (cite && quote && cite.start < quote.end && quote.start < cite.end) return unmarked(rawText);
  // A whole work may carry a second title: its original-language one, or the collected edition it is cited in.
  const second = italic === "title" ? span("title", 1) : null;
  if (cite && second && cite.start < second.end && second.start < cite.end) return unmarked(rawText);

  const quoteIt = quote && !(QUOTE_MARKS.has(points[quote.start - 1] ?? "") && QUOTE_MARKS.has(points[quote.end] ?? ""));
  // Insertions by position. At one position closings come before openings.
  type Ins = { at: number; rank: number; html: string; plain: string; quote: boolean };
  const ins: Ins[] = [];
  for (const c of [cite, second]) {
    if (!c) continue;
    ins.push({ at: c.start, rank: 1, html: "<cite>", plain: "", quote: false });
    ins.push({ at: c.end, rank: 0, html: "</cite>", plain: "", quote: false });
  }
  if (quote && quoteIt) {
    ins.push({ at: quote.start, rank: 1, html: OPEN_QUOTE, plain: OPEN_QUOTE, quote: true });
    ins.push({ at: quote.end, rank: 0, html: CLOSE_QUOTE, plain: CLOSE_QUOTE, quote: true });
  }
  if (!ins.length) return unmarked(rawText);
  ins.sort((a, b) => a.at - b.at || a.rank - b.rank);

  let html = "";
  let plain = "";
  let plainLen = 0;
  const addedQuotes: number[] = [];
  let i = 0;
  for (let p = 0; p <= points.length; p++) {
    while (i < ins.length && ins[i]!.at === p) {
      const x = ins[i++]!;
      html += x.html;
      if (x.quote) addedQuotes.push(plainLen);
      plain += x.plain;
      plainLen += Array.from(x.plain).length;
    }
    if (p < points.length) {
      html += escapeHtml(points[p]!);
      plain += points[p]!;
      plainLen += 1;
    }
  }
  const out: RenderedReference = { html, plain, addedQuotes, marked: true };
  return stripCheck(rawText, out) ? out : unmarked(rawText);
}

/**
 * The check that proves no word changed: strip the tags, decode the entities,
 * remove only the quote marks the renderer added (at the positions it
 * recorded); the result must equal the raw text exactly.
 */
export function stripCheck(rawText: string, rendered: RenderedReference): boolean {
  const text = Array.from(decodeHtml(rendered.html.replace(/<\/?cite>/g, "")));
  for (const pos of [...rendered.addedQuotes].sort((a, b) => b - a)) {
    if (!QUOTE_MARKS.has(text[pos] ?? "")) return false;
    text.splice(pos, 1);
  }
  return text.join("") === rawText && decodeHtml(rendered.html.replace(/<[^>]*>/g, "")) === rendered.plain;
}

/** A DOI as the bare link the page shows. */
export const doiUrl = (doi: string): string => `https://doi.org/${doi}`;

/**
 * The structured parts of a placed reference, for Crossref's `<citation>`
 * (docs/journal-references.md §5). Only what Crossref names; empty values left out.
 */
export function crossrefParts(kind: string | null | undefined, fields: readonly RenderFieldSpan[]): { journalTitle?: string; volumeTitle?: string; articleTitle?: string; author?: string; year?: string; volume?: string; issue?: string; firstPage?: string } {
  const get = (f: string) => fields.find((x) => x.field === f && (x.ordinal ?? 0) === 0)?.value.trim() || undefined;
  const out: ReturnType<typeof crossrefParts> = {};
  const title = get("title");
  const container = get("container");
  const { italic } = markupFor(kind);
  if (kind === "article" || kind === "magazine_article") {
    if (container) out.journalTitle = container;
    if (title) out.articleTitle = title;
  } else if (italic === "title") {
    if (title) out.volumeTitle = title;
  } else if (italic === "container") {
    if (container) out.volumeTitle = container;
    if (title) out.articleTitle = title;
  }
  const a = get("author");
  if (a) {
    const surname = a.includes(",") ? a.split(",")[0]!.trim() : (a.split(/\s+/).pop() ?? "");
    if (surname) out.author = surname;
  }
  const y = get("year")?.match(/\d{4}/)?.[0];
  if (y) out.year = y;
  const volume = get("volume");
  if (volume) out.volume = volume;
  const issue = get("issue");
  if (issue) out.issue = issue;
  const fp = get("pages")?.split(/[-–—]/)[0]?.trim();
  if (fp) out.firstPage = fp;
  return out;
}
