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

/** Each kind as staff read it. */
export const CITATION_KIND_LABEL: Record<CitationKind, string> = {
  book: "Book",
  edited_book: "Edited book",
  chapter: "Chapter",
  article: "Journal article",
  magazine_article: "Magazine article",
  thesis: "Thesis",
  report: "Report",
  web_page: "Web page",
  film: "Film",
  conference_paper: "Conference paper",
  unpublished: "Unpublished work",
  other: "Other",
};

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

const WHOLE_WORKS: readonly CitationKind[] = ["book", "edited_book", "thesis", "report", "web_page", "film", "unpublished"];
const PARTS: readonly CitationKind[] = ["chapter", "article", "magazine_article", "other"];

/**
 * What is italic and what is quoted is derived from the kind, never stored.
 * A whole work italicises its titles (an unpublished manuscript or essay
 * standing alone is one); a part quotes its titles and italicises its
 * containers. A conference paper's container is the conference, whose name
 * stays plain (a paper published in a book is a `chapter`). `other` is an entry
 * that is not one work (several run together, say): marked up as a part is, and
 * never sent on as structured data. An unclassified (null) kind gets no markup.
 */
export function markupFor(kind: string | null | undefined): { italic: "title" | "container" | null; quoted: "title" | null } {
  if (kind && (WHOLE_WORKS as readonly string[]).includes(kind)) return { italic: "title", quoted: null };
  if (kind && (PARTS as readonly string[]).includes(kind)) return { italic: "container", quoted: "title" };
  if (kind === "conference_paper") return { italic: null, quoted: "title" };
  return { italic: null, quoted: null };
}

/**
 * True when a field's styled capitals still hold once the reference is `to`
 * rather than `from`. A title takes headline case as a whole work and sentence
 * case as a part (docs/journal-references.md §9), so one that changes sides is
 * shown as typed until it is styled again. A container is styled one way only.
 */
export function stylingHolds(field: string, from: string | null, to: string | null): boolean {
  if (field !== "title") return true;
  const as = (kind: string | null) => {
    const { italic, quoted } = markupFor(kind);
    return italic === "title" ? "whole" : quoted === "title" ? "part" : null;
  };
  return as(from) === as(to);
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
  styled?: string | null;
};

const isIn = (list: readonly string[], v: string | null | undefined) => v != null && list.includes(v);

/**
 * True when `styled` is `value` with only capitals changed: as many characters,
 * each the same letter. It is what a title is shown as (docs/journal-references.md §9).
 */
export function onlyCapitalsDiffer(value: string, styled: string): boolean {
  const a = Array.from(value);
  const b = Array.from(styled);
  return a.length === b.length && a.every((c, i) => c === b[i] || c.toLowerCase() === b[i]!.toLowerCase());
}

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
    if (f.styled != null && !onlyCapitalsDiffer(f.value, f.styled)) problems.push(`${label}: the styled text changes more than capitals`);
  }
  return problems;
}

// ─── Rendering (docs/journal-references.md §3) ─────────────────────────────
// The page shows `raw_text` with markup added at the spans and changes no word.
// A reference that is not placed, or whose spans do not hold, is its raw text
// escaped, as before.

export type RenderFieldSpan = { field: string; ordinal?: number; spanStart: number; spanEnd: number; value: string; styled?: string | null };

export type RenderedReference = {
  /** The HTML to show. Everything from the author is escaped; only `<cite>` is added. */
  html: string;
  /** The plain form: the raw text, titles in their styled capitals, plus the quote marks the renderer added. */
  plain: string;
  /** Positions (Unicode code points) in `plain` of the quote marks the renderer added. */
  addedQuotes: number[];
  /** True when markup or capitals were applied; false when this is the raw text, escaped. */
  marked: boolean;
};

const QUOTE_MARKS = new Set(["‘", "’", "“", "”", "'", '"']);
const OPENING_MARKS = new Set([...QUOTE_MARKS, "„", "‚", "«"]);
const CLOSING_MARKS = new Set([...QUOTE_MARKS, "»"]);
const DOUBLE_MARKS = new Set(["“", "”", '"', "„", "«", "»"]);

/** The mark typed right before `start`, or one space before it when it opens there (`(1990) " Title"`), if any. */
function typedOpening(points: readonly string[], start: number): string | null {
  const before = (n: number) => points[start - n] ?? "";
  if (OPENING_MARKS.has(before(1))) return before(1);
  return /^\s$/.test(before(1)) && OPENING_MARKS.has(before(2)) && /^[\s([]?$/.test(before(3)) ? before(2) : null;
}

/** The mark typed right after `end`, or after the stop or comma there ("Title." and "Title," are closed). */
function typedClosing(points: readonly string[], end: number): string | null {
  if (CLOSING_MARKS.has(points[end] ?? "")) return points[end]!;
  let i = end;
  while (i < end + 3 && /^[.,;:!?…]$/.test(points[i] ?? "")) i++;
  return i > end && CLOSING_MARKS.has(points[i] ?? "") && !/^[\p{L}\p{N}]$/u.test(points[i + 1] ?? "") ? points[i]! : null;
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function decodeHtml(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|#39);/g, (_m, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e]!);
}

const unmarked = (rawText: string): RenderedReference => ({ html: escapeHtml(rawText), plain: rawText, addedQuotes: [], marked: false });

/**
 * The reference as HTML. On a placed reference every whole-work span (a whole
 * work's titles, or a part's containers) is wrapped in `<cite>`, and each of a
 * part's titles gets ‘ and ’, except on a side where the text already has a
 * quote mark. A whole work named inside a quoted title ("Remarks on Being and
 * Time") is a container of ordinal 1 or more, italic within the quotes; ordinal
 * 0 is the work the part is in, and never sits inside the title. Anything
 * doubtful (not placed, no kind, a span that is not the text it names, spans
 * that overlap in any other way, or a render that fails its own strip check) is
 * the raw text, escaped.
 */
export function renderReference(rawText: string, ref: { kind?: string | null; placed?: boolean | null; fields?: readonly RenderFieldSpan[] }): RenderedReference {
  if (!ref.placed || !ref.fields?.length) return unmarked(rawText);
  const { italic, quoted } = markupFor(ref.kind);
  const points = Array.from(rawText);
  const spansOf = (field: string | null) => ref.fields!.filter((f) => field && f.field === field).map((f) => ({ start: f.spanStart, end: f.spanEnd, ordinal: f.ordinal ?? 0, value: f.value, styled: f.styled }));
  // A conference's own name (container 0) is plain; a book named in the paper's title is not.
  const cites = ref.kind === "conference_paper" ? spansOf("container").filter((c) => c.ordinal > 0) : spansOf(italic);
  const quotes = spansOf(quoted);
  const all = [...cites, ...quotes];
  if (!all.length) return unmarked(rawText);
  if (all.some((x) => !(Number.isInteger(x.start) && Number.isInteger(x.end) && x.start >= 0 && x.end > x.start && x.end <= points.length && points.slice(x.start, x.end).join("") === x.value))) return unmarked(rawText);
  type Span = (typeof all)[number];
  const apart = (a: Span, b: Span) => a.end <= b.start || b.end <= a.start;
  const inside = (cite: Span, quote: Span) => cite.ordinal > 0 && cite.start >= quote.start && cite.end <= quote.end;
  if ([cites, quotes].some((list) => list.some((a, i) => list.slice(i + 1).some((b) => !apart(a, b))))) return unmarked(rawText);
  if (cites.some((c) => quotes.some((q) => !apart(c, q) && !inside(c, q)))) return unmarked(rawText);

  // Insertions by position. At one position closings come before openings, and a
  // quote mark goes outside the `<cite>` it shares an end with.
  type Ins = { at: number; rank: number; html: string; plain: string; quote: boolean };
  const ins: Ins[] = [];
  for (const c of cites) {
    ins.push({ at: c.start, rank: 3, html: "<cite>", plain: "", quote: false });
    ins.push({ at: c.end, rank: 0, html: "</cite>", plain: "", quote: false });
  }
  for (const q of quotes) {
    const opening = typedOpening(points, q.start);
    const closing = typedClosing(points, q.end);
    // A mark typed on one side only is matched in kind on the other.
    const double = DOUBLE_MARKS.has(opening ?? closing ?? "");
    const open = double ? "“" : "‘";
    const close = double ? "”" : "’";
    if (!opening) ins.push({ at: q.start, rank: 2, html: open, plain: open, quote: true });
    if (!closing) ins.push({ at: q.end, rank: 1, html: close, plain: close, quote: true });
  }
  // Titles take their styled capitals; one that differs in anything else is ignored.
  // A book named in a quoted title comes after the title, so its own capitals stand.
  const shown = [...points];
  for (const s of [...quotes, ...cites]) {
    if (s.styled == null || !onlyCapitalsDiffer(s.value, s.styled)) continue;
    Array.from(s.styled).forEach((c, i) => (shown[s.start + i] = c));
  }
  if (!ins.length && shown.every((c, i) => c === points[i])) return unmarked(rawText);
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
      html += escapeHtml(shown[p]!);
      plain += shown[p]!;
      plainLen += 1;
    }
  }
  const out: RenderedReference = { html, plain, addedQuotes, marked: true };
  return stripCheck(rawText, out) ? out : unmarked(rawText);
}

/**
 * The check that proves no word changed: strip the tags, decode the entities,
 * remove only the quote marks the renderer added (at the positions it
 * recorded); the result must be the raw text with at most capitals changed.
 */
export function stripCheck(rawText: string, rendered: RenderedReference): boolean {
  const text = Array.from(decodeHtml(rendered.html.replace(/<\/?cite>/g, "")));
  for (const pos of [...rendered.addedQuotes].sort((a, b) => b - a)) {
    if (!QUOTE_MARKS.has(text[pos] ?? "")) return false;
    text.splice(pos, 1);
  }
  return onlyCapitalsDiffer(rawText, text.join("")) && decodeHtml(rendered.html.replace(/<[^>]*>/g, "")) === rendered.plain;
}

const NUMBER_FIELDS: ReadonlySet<string> = new Set(["year", "original_year", "volume", "issue", "pages", "edition"]);

/** True when a number field starts or ends inside a longer number ("8" read from "28(1)"): what it says is false. */
export function cutsANumber(rawText: string, f: { field: string; spanStart: number; spanEnd: number }): boolean {
  if (!NUMBER_FIELDS.has(f.field)) return false;
  const points = Array.from(rawText);
  const digit = (i: number) => /^\p{Nd}$/u.test(points[i] ?? "");
  return (digit(f.spanStart - 1) && digit(f.spanStart)) || (digit(f.spanEnd - 1) && digit(f.spanEnd));
}

/** Initials as typed: "E", "E.", "J-P.", "R.D.", or two or three capitals run together ("WG"). */
const isInitials = (word: string) => /^\p{Lu}(?:(?:\.-?|-)\p{Lu}){0,3}[.-]*$/u.test(word) || /^\p{Lu}{2,3}$/u.test(word);

/** The small words before a surname: "van den", "du", "de la". */
const NAME_PREFIX = /^(?:van|von|vom|zu|de|del|della|den|der|des|di|du|da|dos|la|le|el|al|ben|ter|ten|y)$/iu;

/**
 * The first author's surname as Crossref wants it, or nothing when the field
 * does not surely hold one. It is what stands before the comma ("Rowe, D."),
 * before the initials ("Rowe D.", "Rowe D. van") or after them ("D. Rowe").
 * With neither, only a prefix ("van den Berg") or "et al." shows that the words
 * are a person's name. Anything else may be an organisation, a website or a
 * character, and a field that starts after another word may be a forename or
 * the second author: nothing is sent for those.
 */
function authorSurname(field: RenderFieldSpan): string | undefined {
  if (field.spanStart > 0) return undefined;
  const alone = field.value.replace(/\s+(?:et\.?\s?al|and others)\b.*$/iu, "");
  const value = alone.replace(/\s+(?:and|&|\/)\s.*$/iu, "");
  const [first = "", ...rest] = value.split(",").map((s) => s.trim());
  const words = first.split(/\s+/).filter(Boolean);
  const named = (list: string[]) => {
    const name = [...list];
    while (name.length > 1 && (NAME_PREFIX.test(name.at(-1)!) || /^(?:[JS]r\.?|I{2,3})$/.test(name.at(-1)!))) name.pop();
    if (/^the$/i.test(name[0]!)) return undefined;
    const text = name.join(" ").replace(/\.+$/, "");
    return /\p{L}{2}/u.test(text) && /^[\p{L}'’ʻ][\p{L}\p{M}'’ʻ\s.–-]*$/u.test(text) ? text : undefined;
  };
  // A single surname, with any prefixes before it.
  const single = (list: string[]) => (list.length > 0 && list.slice(0, -1).every((w) => NAME_PREFIX.test(w)) ? named(list) : undefined);

  // "International DOI": three capitals without stops are letters for an organisation as often as initials.
  if ([...words.slice(1), ...rest].some((w) => /^\p{Lu}{3}$/u.test(w))) return undefined;

  const at = words.findIndex((w, i) => i > 0 && isInitials(w));
  if (at > 0 && !isInitials(words[0]!)) return words.slice(at).every((w) => isInitials(w) || NAME_PREFIX.test(w)) ? named(words.slice(0, at)) : undefined;
  // After the comma, forenames or initials: "D.", "Dorothy E.", "van, E.", never a sentence.
  const given = rest.join(" ").replace(/[:;.\s]+$/, "").split(/\s+/).filter(Boolean);
  if (given.length > 0) return given.length <= 4 && given.every((w) => /^(?:\p{Lu}[\p{L}\p{M}.'’-]*|\p{Ll}\.?)$/u.test(w) || NAME_PREFIX.test(w)) ? named(words) : undefined;
  if (words.length > 1 && /^\p{Lu}(?:[.-]|$)/u.test(words[0]!)) return single(words.slice(words.findIndex((w) => !isInitials(w))));
  return alone !== field.value || (words.length > 1 && NAME_PREFIX.test(words[0]!)) ? single(words) : undefined;
}

/** A DOI as the bare link the page shows. */
export const doiUrl = (doi: string): string => `https://doi.org/${doi}`;

/**
 * The structured parts of a placed reference, for Crossref's `<citation>`
 * (docs/journal-references.md §5). Only what Crossref names; empty values left out.
 */
export function crossrefParts(kind: string | null | undefined, fields: readonly RenderFieldSpan[]): { journalTitle?: string; volumeTitle?: string; articleTitle?: string; author?: string; year?: string; volume?: string; issue?: string; firstPage?: string } {
  // The titles as shown, so a deposit and the page agree.
  const get = (f: string) => {
    const x = fields.find((y) => y.field === f && (y.ordinal ?? 0) === 0);
    return (x && x.styled != null && onlyCapitalsDiffer(x.value, x.styled) ? x.styled : x?.value)?.trim() || undefined;
  };
  const out: ReturnType<typeof crossrefParts> = {};
  const title = get("title");
  const container = get("container");
  if (kind === "other") return out; // not one work: nothing to state about it
  const { italic } = markupFor(kind);
  if (kind === "article" || kind === "magazine_article") {
    if (container) out.journalTitle = container;
    if (title) out.articleTitle = title;
  } else if (italic === "title") {
    if (title) out.volumeTitle = title;
  } else if (italic === "container") {
    if (container) out.volumeTitle = container;
    if (title) out.articleTitle = title;
  } else if (kind === "conference_paper") {
    if (title) out.articleTitle = title; // the conference is not a volume
  }
  const author = fields.find((x) => x.field === "author" && (x.ordinal ?? 0) === 0);
  const surname = author && authorSurname(author);
  if (surname) out.author = surname;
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
