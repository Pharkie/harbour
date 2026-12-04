// Archive-search vocabulary shared by the service (which runs the SQL) and the
// journal page (which renders the result). Client-safe: no DB, no services.
//
// The matching itself is Postgres's — `websearch_to_tsquery` over the generated
// `search_tsv` column. What lives here is everything AROUND that: how an author
// is matched, and how a `ts_headline` snippet is carried to the page without
// putting a string of database-derived HTML through `set:html`.

/**
 * The author haystack: every author's stored name AND the byline the results
 * list actually prints.
 *
 * 🛑 THE PRINTED BYLINE IS THE POINT. Names are stored as "Maria Hollis"
 * but the archive prints "Hollis, M.", and a reader's most natural move —
 * copying the name off the screen — returned nothing at all. Same for
 * "van Dalen, A.". Both work because the string they copied is in here.
 *
 * Author names deliberately stay OUT of `search_tsv`: they live in a joined
 * table, so a generated column cannot see them, and the alternative (a
 * denormalised column maintained by hand on four write paths) buys a stemmed
 * match on proper nouns, which is worth nothing. The population this matches
 * against is already loaded for the facet counts, so this costs no query.
 */
export function authorHaystack(names: string[], byline: string): string {
  return `${names.join(" ")} ${byline}`.toLowerCase();
}

/**
 * Does a lowercased haystack contain the query?
 *
 * SUBSTRING, not a word match, because what it is asked about is never prose:
 * an author byline the reader may have copied off the screen in fragments
 * ("Hollis, M."), or a newsletter issue's title, which is a date
 * ("Newsletter, April 2012"). Both are proper nouns and numbers,
 * where the English stemmer has nothing useful to say and `websearch_to_tsquery`
 * would throw the punctuation away. Everything that IS prose — every article
 * body, every page of the magazine — is matched in Postgres against a tsvector
 * instead, where "shame" is correctly distinguished from "ashamed".
 */
export function matchesHaystack(haystack: string, query: string): boolean {
  const q = query.trim().toLowerCase();
  return q.length > 0 && haystack.includes(q);
}

/** The author case, named for its caller. */
export const matchesAuthor = matchesHaystack;

/**
 * Sentinels wrapping a matched word in a `ts_headline` snippet.
 *
 * Private-use codepoints, not `<b>`: the snippet is built from article body
 * text, so anything that arrived as markup would have to be rendered with
 * `set:html` to show the highlight — a database string interpolated into the
 * page as HTML, which is the shape of an XSS bug. These cannot occur in a
 * journal article, survive JSON and psql intact, and are split apart into real
 * elements by `splitHighlights` below.
 *
 * Written as codepoints on purpose: a literal private-use character is invisible
 * in a diff, and one stray editor round-trip would replace it with U+FFFD.
 */
export const HL_START = String.fromCharCode(0xe000);
export const HL_STOP = String.fromCharCode(0xe001);

/** The `ts_headline` options string. One fragment, long enough to read as a
 *  sentence and short enough to sit on a result row. The sentinels are quoted
 *  because Postgres parses this string itself. */
export const HEADLINE_OPTIONS = `StartSel="${HL_START}", StopSel="${HL_STOP}", MaxWords=30, MinWords=15, ShortWord=3, MaxFragments=1`;

export type SnippetPart = { text: string; hit: boolean };

/** Split a sentinel-marked headline into plain and matched runs, so the page can
 *  render `<mark>` as an element instead of as markup. Unpaired sentinels are
 *  dropped rather than trusted. */
export function splitHighlights(headline: string): SnippetPart[] {
  const parts: SnippetPart[] = [];
  let rest = headline;
  while (rest.length > 0) {
    const start = rest.indexOf(HL_START);
    if (start === -1) break;
    const stop = rest.indexOf(HL_STOP, start + 1);
    if (stop === -1) break;
    if (start > 0) parts.push({ text: rest.slice(0, start), hit: false });
    parts.push({ text: rest.slice(start + HL_START.length, stop), hit: true });
    rest = rest.slice(stop + HL_STOP.length);
  }
  const tail = rest.replaceAll(HL_START, "").replaceAll(HL_STOP, "");
  if (tail.length > 0) parts.push({ text: tail, hit: false });
  return parts.filter((p) => p.text.length > 0);
}
