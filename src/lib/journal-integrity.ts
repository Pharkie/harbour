/**
 * The verdict logic of the journal integrity sweep
 * (`scripts/dev/journal-integrity-sweep.ts`) and of the checks run on an issue
 * being added (`src/lib/journal-upload-checks.ts`): normalisers, matchers and
 * detectors, with no I/O, so each rule that decides "fault" or "fine" can be
 * tested on its own. Thresholds live here as named constants; the sweep's
 * `summary.md` repeats the values it ran with.
 */

import { JOURNAL_TITLE, ORG_NAME } from "./org.js";

// ─── Text normalisation ──────────────────────────────────────────────────────

/** Lower case, ligatures and compatibility forms folded (NFKC), accents
 *  dropped, curly quotes and dashes made plain, whitespace collapsed. */
export function foldText(s: string): string {
  return s
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/[\u0300-\u036F]/g, "")
    .replace(/[\u2018\u2019\u201A\u201B\u2032`\u00B4]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\u00AD/g, "")
    .toLowerCase()
    // Letters NFD leaves whole: "Draeby" for the ae ligature, "Sorensen" for o-slash.
    .replace(/[\u00E6\u01FD]/g, "ae")
    .replace(/\u0153/g, "oe")
    .replace(/\u00F8/g, "o")
    .replace(/\u00DF/g, "ss")
    .replace(/\u0142/g, "l")
    .replace(/\u0111/g, "d")
    .replace(/\u00FE/g, "th")
    .replace(/\s+/g, " ")
    .trim();
}

/** Word tokens for comparison: folded, letters and digits only, `&` read as "and". */
export function words(s: string): string[] {
  return foldText(s)
    .replace(/&/g, " and ")
    .replace(/'/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** A title reduced to its words, so punctuation, case and accents never decide a match. */
export const normTitle = (s: string): string => words(s).join(" ");

/** A name reduced to its letters: "du Plock", "Du-Plock" and "duplock" agree. */
export const normName = (s: string): string => foldText(s).replace(/[^a-z]/g, "");

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Visible text of stored HTML. Block ends become newlines so paragraphs survive. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|h[1-6]|li|blockquote|div|tr|figcaption|dd|dt)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Text of each heading element in stored HTML, in order. */
export function htmlHeadings(html: string): string[] {
  return [...html.matchAll(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/gi)].map((m) => htmlToText(m[1] ?? "")).filter(Boolean);
}

// ─── Names ───────────────────────────────────────────────────────────────────

/**
 * Whether a display name ("Simon du Plock") carries a family name
 * ("du Plock"): the folded display name ends with the folded family name.
 * Comparing endings, not last tokens, is what keeps particles ("van",
 * "du", "de") and double-barrelled names from failing.
 */
export function nameHasFamily(display: string, family: string): boolean {
  const d = normName(display);
  const f = normName(family);
  return f.length > 0 && d.endsWith(f);
}

const PARTICLES = new Set(["van", "von", "de", "du", "der", "den", "della", "di", "da", "le", "la", "del", "dos", "das", "ter", "ten"]);

/** Family name and given names of a "Given Family" display name, particles kept with the family. */
export function splitName(display: string): { given: string[]; family: string } {
  const tokens = display.trim().split(/\s+/).filter(Boolean);
  if (tokens.length <= 1) return { given: [], family: tokens[0] ?? "" };
  let i = tokens.length - 1;
  while (i > 1 && PARTICLES.has((tokens[i - 1] ?? "").toLowerCase())) i--;
  return { given: tokens.slice(0, i), family: tokens.slice(i).join(" ") };
}

/** Edit distance, capped: returns `cap + 1` as soon as the distance must exceed `cap`. */
export function editDistance(a: string, b: string, cap = 2): number {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (Math.min(...cur) > cap) return cap + 1;
    prev = cur;
  }
  return prev[b.length]!;
}

/** Pairs of names with the same first given name whose family names differ by one letter ("Spinelli", "Spinnelli"). */
export function misspeltFamilyPairs(names: readonly string[]): [string, string][] {
  const out: [string, string][] = [];
  const parsed = names.map((n) => ({ n, s: splitName(n) })).map(({ n, s }) => ({ n, g: normName(s.given[0] ?? ""), f: normName(s.family) }));
  for (let i = 0; i < parsed.length; i++) {
    for (let j = i + 1; j < parsed.length; j++) {
      const x = parsed[i]!;
      const y = parsed[j]!;
      if (!x.g || x.g !== y.g || x.f === y.f || Math.min(x.f.length, y.f.length) < 5) continue;
      if (editDistance(x.f, y.f, 1) <= 1) out.push([x.n, y.n]);
    }
  }
  return out;
}

/** Why an author name looks like something other than one person's name, or null. */
export function oddAuthorName(name: string): string | null {
  const n = name.trim();
  if (!n) return "empty";
  if (/\d/.test(n)) return "contains a digit";
  if (/(^|\s)(and|&)(\s|$)/i.test(n) || n.includes(";")) return "looks like two people";
  if (/,/.test(n)) return "contains a comma";
  if (/^(dr|prof|professor|mr|mrs|ms|rev|sir)\.?\s/i.test(n)) return "starts with a title";
  if (n.split(/\s+/).length === 1) return "one word only";
  if (n.length > 45) return "longer than 45 characters";
  if (n === n.toUpperCase() && /[A-Z]{3}/.test(n)) return "all capitals";
  if (n === n.toLowerCase()) return "all lower case";
  return null;
}

/**
 * Groups of author names that are probably one person written two ways:
 * the same folded family name and the same first initial, but different
 * display strings ("E. Smith" and "Emma Smith", "Esteban Marlow" and
 * "Esteban Marllow" do not group; "Esteban Marlow" and "E Marlow" do).
 * A group also forms when two names fold to the same letters ("Anne-Marie
 * Smith", "Anne Marie Smith"). `exclude` takes folded family names.
 */
export function authorVariantGroups(
  counts: Map<string, number>,
  exclude: ReadonlySet<string> = new Set(),
): { key: string; names: { name: string; count: number }[]; why: string }[] {
  const byKey = new Map<string, Set<string>>();
  const add = (key: string, name: string): void => {
    const set = byKey.get(key) ?? new Set<string>();
    set.add(name);
    byKey.set(key, set);
  };
  for (const name of counts.keys()) {
    const { given, family } = splitName(name);
    const fam = normName(family);
    if (!fam || exclude.has(fam)) continue;
    const initial = normName(given[0] ?? "").slice(0, 1);
    add(`initial:${fam}|${initial}`, name);
    add(`letters:${normName(name)}`, name);
  }
  const seen = new Set<string>();
  const out: { key: string; names: { name: string; count: number }[]; why: string }[] = [];
  for (const [key, set] of byKey) {
    if (set.size < 2) continue;
    const names = [...set].sort();
    const sig = names.join("\u0000");
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push({
      key,
      names: names.map((name) => ({ name, count: counts.get(name) ?? 0 })),
      why: key.startsWith("letters:") ? "same letters" : "same family name and first initial",
    });
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

// ─── Encoding and extraction faults ──────────────────────────────────────────

export type EncodingHit = { kind: string; sample: string };

const ENCODING_RULES: [string, RegExp][] = [
  // UTF-8 read as Latin-1/Windows-1252: "Ã©", "â€™", "Â ".
  ["mojibake", /\u00C3[\u0080-\u00BF]|\u00E2\u20AC[\u0080-\u00BF\u2018-\u201E\u2020-\u2026\u2122\u0153\u0161\u017E]|\u00C2[\u00A0-\u00BF]/],
  ["replacement character", /\uFFFD/],
  ["private-use glyph", /[\uE000-\uF8FF]/],
  ["ligature glyph", /[\uFB00-\uFB06]/],
  // Control characters are exactly what this rule looks for.
  // eslint-disable-next-line no-control-regex
  ["control character", /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/],
  ["soft hyphen", /\u00AD/],
];

/** Every encoding fault in a string, one hit per kind, with a little context. */
export function encodingHits(s: string): EncodingHit[] {
  const hits: EncodingHit[] = [];
  for (const [kind, re] of ENCODING_RULES) {
    const m = re.exec(s);
    if (m) hits.push({ kind, sample: context(s, m.index, m[0].length) });
  }
  return hits;
}

function context(s: string, at: number, len: number, pad = 30): string {
  return s
    .slice(Math.max(0, at - pad), at + len + pad)
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Line-end hyphenation left in running text: "exis- tential". A candidate
 * counts only when the joined word is a word the corpus otherwise uses
 * (`vocabulary`, folded words with counts) and the hyphenated compound is
 * not, which keeps "self- and other-" and real compounds out.
 */
export function brokenHyphenation(text: string, vocabulary: ReadonlyMap<string, number>): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b(\p{Ll}{2,})[-\u00AD\u2010]\s+(\p{Ll}{2,})\b/gu)) {
    const a = m[1] ?? "";
    const b = m[2] ?? "";
    if (["and", "or", "to", "nor", "than", "as"].includes(b)) continue;
    const joined = foldText(a + b);
    if ((vocabulary.get(joined) ?? 0) >= 2) out.push(`${a}- ${b}`);
  }
  return out;
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The journal's own running head left in the text: the journal's title
 * ("Journal of Example Studies 23.1"), or "Journal of the <Society's name>" with its
 * own volume and issue, followed by this article's own issue. Citing ANOTHER
 * issue of the journal is ordinary prose and does not count.
 */
export function runningHeadLeaks(text: string, volume: number, issue: number): string[] {
  const title = JOURNAL_TITLE.trim().split(/\s+/).map(escapeRegExp).join("\\s+");
  const re = new RegExp(`${title}[:,]?\\s*(?:Journal of the ${escapeRegExp(ORG_NAME)}[:,]?\\s*)?${volume}\\s*\\.\\s*${issue}(?!\\d)`, "gi");
  return [...text.matchAll(re)].map((m) => context(text, m.index ?? 0, m[0].length));
}

/** Paragraphs that are only a page number, as a page break leaves them. */
export function pageNumberParagraphs(text: string): string[] {
  return text
    .split(/\n+/)
    .map((p) => p.trim())
    .filter((p) => /^\d{1,3}$/.test(p));
}

// ─── Body against print ──────────────────────────────────────────────────────

/** Running heads and page numbers out of `pdftotext` output, and line-end hyphens joined. */
export function cleanPdfText(raw: string, opts: { runningHeads?: readonly string[] } = {}): string {
  const heads = new Set((opts.runningHeads ?? []).map((h) => foldText(h)));
  const lines = raw.replace(/\f/g, "\n").split("\n");
  const kept: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (/^\d{1,3}$/.test(t)) continue;
    if (heads.has(foldText(t))) continue;
    kept.push(t);
  }
  return kept.join("\n").replace(/(\p{Ll})[-\u00AD]\n(\p{Ll})/gu, "$1$2");
}

/** Lines of a PDF's text that recur on several pages: its running heads. */
export function repeatedLines(raw: string, minPages = 3): string[] {
  const pages = raw.split("\f");
  const onPages = new Map<string, Set<number>>();
  pages.forEach((page, i) => {
    const lines = page.split("\n").map((l) => l.trim()).filter(Boolean);
    // Only the first and last two lines of a page are where a running head sits.
    for (const l of [...lines.slice(0, 2), ...lines.slice(-2)]) {
      if (/^\d{1,3}$/.test(l) || l.length > 120) continue;
      const set = onPages.get(l) ?? new Set<number>();
      set.add(i);
      onPages.set(l, set);
    }
  });
  return [...onPages].filter(([, p]) => p.size >= minPages).map(([l]) => l);
}

/** Overlapping runs of `n` words, joined by spaces. */
export function shingles(tokens: readonly string[], n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i + n <= tokens.length; i++) out.push(tokens.slice(i, i + n).join(" "));
  return out;
}

/**
 * Passages of `print` absent from `harbour`: maximal runs of print words
 * whose every `n`-word shingle is missing from Harbour, kept when the run is
 * at least `minWords` long. Each run comes back as its word count and opening.
 */
export function missingPassages(
  print: readonly string[],
  harbour: readonly string[],
  n = SHINGLE,
  minWords = MISSING_RUN_WORDS,
): { words: number; at: number; sample: string }[] {
  const have = new Set(shingles(harbour, n));
  const miss = shingles(print, n).map((s) => !have.has(s));
  const out: { words: number; at: number; sample: string }[] = [];
  let i = 0;
  while (i < miss.length) {
    if (!miss[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < miss.length && miss[j]) j++;
    // A run of k missing shingles covers k + n - 1 words, of which the first
    // and last n - 1 may be shared with matching text on either side.
    const len = j - i - (n - 1);
    if (len >= minWords) out.push({ words: len, at: i, sample: print.slice(i + n - 1, i + n - 1 + 18).join(" ") });
    i = j;
  }
  return out;
}

/**
 * The stretch of print that is this article: from the first to the last
 * `n`-word shingle Harbour also holds. A PDF cut from the printed issue by
 * page range carries the neighbouring pieces on its first and last pages
 * (book reviews above all), and those must not count as missing.
 */
export function alignedSpan(print: readonly string[], harbour: readonly string[], n = SHINGLE): { start: number; end: number } | null {
  const have = new Set(shingles(harbour, n));
  const sh = shingles(print, n);
  let first = -1;
  let last = -1;
  sh.forEach((s, i) => {
    if (have.has(s)) {
      if (first < 0) first = i;
      last = i;
    }
  });
  return first < 0 ? null : { start: first, end: last + n };
}

/** A review or report title without its "Book Review:" label or "(second review)" tag. */
export function printedTitle(title: string): string {
  return title
    .replace(/^(book|film|exhibition|theatre|play|conference|dvd|event)\s+(review|report)s?\s*:\s*/i, "")
    .replace(/\s*\((first|second|third|another)\s+review\)\s*$/i, "")
    .trim();
}

/**
 * Text Harbour holds more often than print does: each `n`-word shingle
 * counted in both, the excess summed. Returns the excess shingle count and a
 * sample of the first doubled run.
 */
export function doubledText(harbour: readonly string[], print: readonly string[], n = DOUBLE_SHINGLE): { excess: number; sample: string } {
  const count = (tokens: readonly string[]): Map<string, number> => {
    const m = new Map<string, number>();
    for (const s of shingles(tokens, n)) m.set(s, (m.get(s) ?? 0) + 1);
    return m;
  };
  const h = count(harbour);
  const p = count(print);
  let excess = 0;
  let sample = "";
  for (const [s, c] of h) {
    const extra = c - Math.max(1, p.get(s) ?? 0);
    if (extra > 0) {
      excess += extra;
      if (!sample) sample = s;
    }
  }
  return { excess, sample };
}

/** Share of a phrase's words found, in order, as one run in a token list. */
export function containsPhrase(haystack: readonly string[], phrase: readonly string[]): boolean {
  if (!phrase.length) return false;
  outer: for (let i = 0; i + phrase.length <= haystack.length; i++) {
    for (let j = 0; j < phrase.length; j++) if (haystack[i + j] !== phrase[j]) continue outer;
    return true;
  }
  return false;
}

/**
 * Whether a page of print carries a title: its first `TITLE_PREFIX_WORDS`
 * words as one run (a long title wraps and a subtitle may be set apart), or,
 * failing that, at least `TITLE_WORD_SHARE` of its distinct words.
 */
export function pageHasTitle(pageTokens: readonly string[], title: string): boolean {
  const t = words(title);
  if (!t.length) return false;
  if (containsPhrase(pageTokens, t.slice(0, TITLE_PREFIX_WORDS))) return true;
  const page = new Set(pageTokens);
  const distinct = [...new Set(t)];
  return distinct.filter((w) => page.has(w)).length / distinct.length >= TITLE_WORD_SHARE;
}

// ─── References ──────────────────────────────────────────────────────────────

const YEAR = /\b(1[5-9]\d\d|20\d\d)[a-z]?\b|\bn\.\s?d\.|\(in press\)|\(forthcoming\)/i;

/**
 * Number of reference entries in a PDF's reference section(s): every section
 * that opens on a line reading "References", "Bibliography", "Works cited"
 * (and the like) and runs to the next blank-line-isolated heading or the end,
 * counted by lines that open the way an entry does ("Surname, I." or
 * "Surname, I. and …" or "Surname (1999)") with a year within the entry.
 */
export function countPdfReferences(text: string): { sections: number; entries: number } {
  const lines = text.split("\n").map((l) => l.trim());
  let sections = 0;
  let entries = 0;
  let inRefs = false;
  let pending: string | null = null;
  const flush = (): void => {
    if (pending !== null && YEAR.test(pending)) entries++;
    pending = null;
  };
  for (const line of lines) {
    if (REF_HEADING.test(line)) {
      flush();
      inRefs = true;
      sections++;
      continue;
    }
    if (!inRefs) continue;
    if (!line) continue;
    if (/^(notes?|endnotes|footnotes|appendix|acknowledg(e)?ments?|biography|author'?s? biography|address for correspondence|correspondence)\b/i.test(line) && line.split(/\s+/).length <= 4) {
      flush();
      inRefs = false;
      continue;
    }
    if (ENTRY_START.test(line)) {
      flush();
      pending = line;
    } else if (pending !== null) pending += ` ${line}`;
  }
  flush();
  return { sections, entries };
}

const REF_HEADING = /^(references?|bibliography|works cited|select(ed)? bibliography|further reading|reference list|references and (further|suggested) reading|sources)\s*:?$/i;
// "Smith, J.", "van Doorne, E.", "Merleau-Ponty, M. (1962)", "Heidegger M (1927)",
// "Smith J. and", "Sartre, J.-P.", "Spinelli, E (2005)", "Smith (1999)".
const ENTRY_START = /^(\p{Lu}[\p{L}'\u2019.-]*\s){0,3}\p{Lu}[\p{L}'\u2019-]+,?\s+(\p{Lu}[.\s-]|\(\d{4}|\(ed|\(eds|\p{Lu}\p{Ll}+[,.]?\s+(\(\d{4}|\p{Lu}\.))|^\p{Lu}[\p{L}'\u2019-]+,\s+\p{Lu}\p{Ll}+/u;

/** Why a stored reference looks like two entries run together, or a fragment of one, or null. */
export function referenceShape(raw: string): string | null {
  const r = raw.trim();
  if (r.length < 25 && !YEAR.test(r)) return "fragment: short and no year";
  if (/^\p{Ll}/u.test(r) && !/^(van|von|de|du|der|den|della|di|da|le|la|bell|hooks)\b/.test(r)) return "fragment: opens in lower case";
  // A second "Surname, I. (year)" or "Surname, I. year" after a full stop.
  const years = [...r.matchAll(/\b(1[5-9]\d\d|20\d\d)[a-z]?\b/g)].length;
  if (years >= 2 && /[.)]\s+(\p{Lu}[\p{L}'\u2019-]+,\s+\p{Lu}\.(\s?\p{Lu}\.)*\s*(\(\d{4}|\d{4}))/u.test(r.slice(15))) return "merged: a second entry follows";
  if (r.length > 600) return "merged: longer than 600 characters";
  return null;
}

// ─── Thresholds (calibrated on the corpus; summary.md prints them) ───────────

/** Shingle length for "missing from Harbour". */
export const SHINGLE = 8;
/** A print passage this many words long, absent from Harbour, is a fault. */
export const MISSING_RUN_WORDS = 40;
/** Shingle length for "doubled in Harbour"; long enough that a repeated phrase is not a doubling. */
export const DOUBLE_SHINGLE = 15;
/** Excess doubled shingles at or above this are a fault (6 = one doubled 20-word sentence). */
export const DOUBLED_MIN_EXCESS = 6;
/** Harbour's words over print's below this is a fault (too little); above HIGH, too much. */
export const WORD_RATIO_LOW = 0.85;
export const WORD_RATIO_HIGH = 1.15;
export const TITLE_PREFIX_WORDS = 5;
/** Wording substitutions against print at or above this list an article. */
export const SUBSTITUTIONS_MIN = 1;
/** Longest rewording counted as one substitution, in words on either side. */
export const SUBSTITUTION_MAX_GAP = 6;
export const TITLE_WORD_SHARE = 0.8;

// ─── Body structure ──────────────────────────────────────────────────────────

const APPENDED = /<div class="jats-(bios|notes|provenance)">[\s\S]*?<\/div>/g;

/** The article's own text: stored body HTML without the appended notes, biographies and provenance. */
export const mainBody = (html: string): string => html.replace(APPENDED, "");

/** Items in the appended notes list. */
export function notesCount(html: string): number {
  const m = /<div class="jats-notes">([\s\S]*?)<\/div>/.exec(html);
  return m ? (m[1]!.match(/<li[\s>]/g) ?? []).length : 0;
}

/** Numeric superscript note markers in the article's own text ("<sup>3</sup>", "<sup>(3)</sup>"). */
export function noteMarkers(html: string): number[] {
  return [...mainBody(html).matchAll(/<sup[^>]*>\s*(?:<a[^>]*>)?\s*\(?(\d{1,3})\)?\s*(?:<\/a>)?\s*<\/sup>/g)].map((m) => Number(m[1]));
}

/**
 * Paragraphs broken where a printed page turned: one paragraph ends with
 * no closing punctuation and the next opens in lower case.
 */
export function pageTurnBreaks(html: string): string[] {
  return [...mainBody(html).matchAll(/([\p{Ll},;]) ?<\/p>\s*<p>(\p{Ll}[\p{Ll}]*)/gu)].map((m) => `…${m[1]}¶${m[2]}`);
}

/** Whether text ends as a sentence does (closing punctuation, a quote or bracket after it, or a reference year). */
export function endsLikeSentence(text: string): boolean {
  return /[.!?…:)\]"'”’*]\s*$/.test(text.trim()) || /\d\s*$/.test(text.trim());
}

/** Cyrillic or Greek letters inside a Latin word ("Methuен"): look-alikes from OCR or a bad font. */
export function lookalikeLetters(text: string): string[] {
  return [...text.matchAll(/[A-Za-z]+[Ͱ-ϿЀ-ӿ]+[A-Za-z]*|[Ͱ-ϿЀ-ӿ]+[A-Za-z]+/g)].map((m) => m[0]);
}

/** Whether the abstract carries the key words line that print sets apart. */
export const keywordsInAbstract = (abstract: string): boolean => /\bkey\s?words?\s*[:.\-–]?\s+\p{Lu}/iu.test(abstract);

// ─── Word substitutions against print ────────────────────────────────────────

/** What Harbour has, what print has, and the four print words before it (to find the place). */
export type Substitution = { harbour: string; print: string; before?: string };

/**
 * Words Harbour has where print has others, at the same place: the two texts
 * are aligned on `n`-word runs both hold exactly once (in order), and a gap
 * between two anchors holding 1-`maxGap` words on EACH side is a substitution.
 * Gaps that are only spacing ("well being" and "wellbeing") are not counted.
 */
export function substitutions(harbour: readonly string[], print: readonly string[], n = 6, maxGap = SUBSTITUTION_MAX_GAP): Substitution[] {
  const once = (tokens: readonly string[]): Map<string, number> => {
    const seen = new Map<string, number>();
    shingles(tokens, n).forEach((s, i) => seen.set(s, seen.has(s) ? -1 : i));
    return seen;
  };
  const h = once(harbour);
  const p = once(print);
  // Anchors in Harbour order, then the longest run increasing in print order.
  const pairs: [number, number][] = [];
  for (const [s, hi] of h) {
    const pi = p.get(s);
    if (hi >= 0 && pi !== undefined && pi >= 0) pairs.push([hi, pi]);
  }
  pairs.sort((x, y) => x[0] - y[0]);
  const lis = increasingRun(pairs.map((x) => x[1]));
  const anchors = lis.map((i) => pairs[i]!);
  const out: Substitution[] = [];
  for (let k = 1; k < anchors.length; k++) {
    const [h0, p0] = anchors[k - 1]!;
    const [h1, p1] = anchors[k]!;
    // Consecutive anchors overlap by n-1 words when the text agrees.
    const hGap = harbour.slice(h0 + n, h1);
    const pGap = print.slice(p0 + n, p1);
    if (h1 - h0 !== p1 - p0 && (hGap.length === 0 || pGap.length === 0)) continue;
    if (!hGap.length || !pGap.length || hGap.length > maxGap || pGap.length > maxGap) continue;
    if (hGap.join("") === pGap.join("")) continue;
    out.push({ harbour: hGap.join(" "), print: pGap.join(" "), before: print.slice(p0 + n - 4, p0 + n).join(" ") });
  }
  return out;
}

/** Indices of a longest strictly increasing subsequence. */
function increasingRun(xs: number[]): number[] {
  const tails: number[] = [];
  const prev: number[] = new Array(xs.length).fill(-1);
  for (let i = 0; i < xs.length; i++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (xs[tails[mid]!]! < xs[i]!) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1]!;
    tails[lo] = i;
  }
  const out: number[] = [];
  for (let i = tails[tails.length - 1] ?? -1; i >= 0; i = prev[i]!) out.push(i);
  return out.reverse();
}

/**
 * A substitution that is a change of wording: the print side is made of real
 * words (each used at least twice across the corpus, Harbour and print
 * together), so OCR debris in an old PDF's text layer does not count, while a
 * typo Harbour introduced ("idealalistic" for "idealistic") does.
 */
export function wordingChange(sub: Substitution, vocabulary: ReadonlyMap<string, number>): boolean {
  // Stray single letters and numbers (a drop cap, a note marker, "i" for "1") are layout, not wording.
  const strip = (s: string): string => s.split(" ").filter((w) => w.length > 1 && !/^\d+$/.test(w)).join(" ");
  if (strip(sub.harbour) === strip(sub.print) || !strip(sub.harbour) || !strip(sub.print)) return false;
  return sub.print.split(" ").every((w) => /^\d+$/.test(w) || (vocabulary.get(w) ?? 0) >= 2);
}
