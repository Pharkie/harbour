// Per-format citation strings for a journal article, built from the metadata we
// hold (authors, title, journal, year, volume, issue, pages, DOI). The OJS plugin
// uses full CSL/citeproc; these are faithful, simpler renderings of the same
// styles — pure + unit-testable. Missing fields are omitted cleanly rather than
// printing "undefined".
//
// 🛑 Every format places the page range the way its own style manual does,
// which is six different ways: a reference without a page range is an
// incomplete reference, and this is a journal whose readers cite it.
//
// Six of the 1,422 articles have no usable range and never will, so every
// branch has to read correctly with the pages absent. That is the case the
// tests pin, not the happy path.

import { initialsOf, splitAuthorName, type AuthorName } from "./author-name.js";

export type CitationMeta = {
  title: string;
  authors: string[]; // display names, e.g. "Edda van Doorne"
  journal: string; // e.g. "Journal of Example Studies"
  year: number | null;
  volume: number | null;
  issue: number | null;
  /** First printed page, or null when unknown. Never zero — see usablePages(). */
  firstPage?: number | null;
  /** Last printed page. Null on a single-page item AND on the four articles
   *  whose stored last page was refused as impossible. */
  lastPage?: number | null;
  doi: string | null;
};

export type CitationFormat = "APA" | "Chicago" | "Harvard" | "MLA" | "BibTeX" | "RIS";
export const CITATION_FORMATS: CitationFormat[] = ["APA", "Chicago", "Harvard", "MLA", "BibTeX", "RIS"];

type Name = AuthorName;

// "Amir Ivo Tarsha" → { given: "Amir Ivo", family: "Tarsha" }; the one rule
// for splitting an author's stored name lives in lib/author-name.
const parseName = splitAuthorName;
const initials = initialsOf;

const doiUrl = (doi: string) => `https://doi.org/${doi.replace(/^https?:\/\/doi\.org\//, "")}`;

/**
 * The page range, per style. `sep` is the style's own dash and `prefix` its own
 * label — an en dash for APA/Chicago/Harvard, a hyphen for MLA, a double hyphen
 * for BibTeX.
 *
 * Returns "" when there is no first page, so a caller can `.filter(Boolean)` it
 * away rather than printing a stray "pp. ".
 */
const pageRange = (m: CitationMeta, sep = "\u2013", prefix = ""): string => {
  if (m.firstPage == null) return "";
  // A single page takes "p." where a range takes "pp." — a style detail that
  // reads as an error when it is wrong.
  const label = prefix ? (m.lastPage != null && m.lastPage !== m.firstPage ? `${prefix}p. ` : `${prefix}. `) : "";
  const range = m.lastPage != null && m.lastPage !== m.firstPage ? `${m.firstPage}${sep}${m.lastPage}` : `${m.firstPage}`;
  return `${label}${range}`;
};
const volIssue = (m: CitationMeta) =>
  m.volume != null ? `${m.volume}${m.issue != null ? `(${m.issue})` : ""}` : "";

// A suffix ("Jr") follows the given names when the family name leads, and
// the family name in natural order.
const withSuffix = (s: string, n: Name) => (n.suffix ? `${s}, ${n.suffix}` : s);
// "van Doorne, E." — family + initials (APA / Harvard).
const famInit = (n: Name) => withSuffix(n.given ? `${n.family}, ${initials(n.given)}` : n.family, n);
// "van Doorne, Edda" — family + full given (Chicago/MLA first author).
const famGiven = (n: Name) => withSuffix(n.given ? `${n.family}, ${n.given}` : n.family, n);
// "King, Jr., Martin Luther": BibTeX's own three-part form, "Last, Jr, First".
const bibName = (n: Name) => (n.suffix ? `${n.family}, ${n.suffix}, ${n.given}`.trimEnd() : n.given ? `${n.family}, ${n.given}` : n.family);
// A BibTeX value sits in braces, so an unbalanced brace in a stored name or
// title would close the field early. Balanced braces are BibTeX's own grouping
// and pass through; otherwise every brace is written as its text command.
const bibValue = (v: string): string => {
  let depth = 0;
  for (const ch of v) {
    depth += ch === "{" ? 1 : ch === "}" ? -1 : 0;
    if (depth < 0) break;
  }
  return depth === 0 ? v : v.replace(/[{}]/g, (b) => (b === "{" ? "\\textbraceleft{}" : "\\textbraceright{}"));
};
// "Edda van Doorne" — natural order (Chicago subsequent authors).
const givenFam = (n: Name) => [n.given, n.family, n.suffix].filter(Boolean).join(" ");

function apaAuthors(names: Name[]): string {
  const a = names.map(famInit);
  if (a.length === 0) return "";
  if (a.length === 1) return a[0]!;
  return `${a.slice(0, -1).join(", ")}, & ${a[a.length - 1]}`;
}

export function buildCitations(meta: CitationMeta): Record<CitationFormat, string> {
  const names = meta.authors.map(parseName);
  const year = meta.year ?? "n.d.";
  const vi = volIssue(meta);
  const doi = meta.doi ? doiUrl(meta.doi) : "";

  // APA 7
  const apaPages = pageRange(meta);
  const apa = [
    `${apaAuthors(names)} (${year}).`,
    `${meta.title}.`,
    `${meta.journal}${vi ? `, ${vi}` : ""}${apaPages ? `, ${apaPages}` : ""}.`,
    doi,
  ]
    .filter(Boolean)
    .join(" ");

  // Chicago (author-date): first author family-first, rest natural order.
  const chicagoAuthors =
    names.length === 0
      ? ""
      : names.length === 1
        ? famGiven(names[0]!)
        : `${famGiven(names[0]!)}, ${names.length === 2 ? "and " : ""}${names
            .slice(1)
            .map(givenFam)
            .join(", ")
            .replace(/, ([^,]*)$/, names.length > 2 ? ", and $1" : "$1")}`;
  const chicago = [
    `${chicagoAuthors}. ${year}.`,
    `"${meta.title}."`,
    `${meta.journal}${vi ? ` ${meta.volume}${meta.issue != null ? ` (${meta.issue})` : ""}` : ""}${pageRange(meta) ? `: ${pageRange(meta)}` : ""}.`,
    doi,
  ]
    .filter(Boolean)
    .join(" ");

  // Harvard (Cite Them Right-ish)
  const harvardAuthors =
    names.length <= 1
      ? names.map(famInit).join("")
      : `${names.slice(0, -1).map(famInit).join(", ")} and ${famInit(names[names.length - 1]!)}`;
  const harvardPages = pageRange(meta, "\u2013", "p");
  const harvard = [
    `${harvardAuthors} (${year})`,
    `'${meta.title}',`,
    `${meta.journal}${vi ? `, ${vi}` : ""}${harvardPages ? `, ${harvardPages}` : ""}.`,
    meta.doi ? `doi: ${meta.doi.replace(/^https?:\/\/doi\.org\//, "")}.` : "",
  ]
    .filter(Boolean)
    .join(" ");

  // MLA 9
  const mlaAuthors =
    names.length === 0
      ? ""
      : names.length === 1
        ? famGiven(names[0]!)
        : names.length === 2
          ? `${famGiven(names[0]!)}, and ${givenFam(names[1]!)}`
          : `${famGiven(names[0]!)}, et al`;
  const mla = [
    `${mlaAuthors}.`,
    `"${meta.title}."`,
    `${meta.journal},`,
    meta.volume != null ? `vol. ${meta.volume},` : "",
    meta.issue != null ? `no. ${meta.issue},` : "",
    pageRange(meta, "-", "p") ? `${year},` : `${year}.`,
    pageRange(meta, "-", "p") ? `${pageRange(meta, "-", "p")}.` : "",
    doi,
  ]
    .filter(Boolean)
    .join(" ");

  // BibTeX
  const first = names[0];
  const key = `${(first?.family ?? "ref").toLowerCase().replace(/[^a-z]/g, "")}${meta.year ?? ""}`;
  const bibFields = [
    ["author", names.map(bibName).join(" and ")],
    ["title", meta.title],
    ["journal", meta.journal],
    ["year", meta.year != null ? String(meta.year) : ""],
    ["volume", meta.volume != null ? String(meta.volume) : ""],
    ["number", meta.issue != null ? String(meta.issue) : ""],
    // BibTeX's own convention is an en-dash written as two hyphens.
    ["pages", pageRange(meta, "--")],
    ["doi", meta.doi ? meta.doi.replace(/^https?:\/\/doi\.org\//, "") : ""],
  ].filter(([, v]) => v) as [string, string][];
  const bibtex = `@article{${key},\n${bibFields.map(([k, v]) => `  ${k} = {${bibValue(v)}}`).join(",\n")}\n}`;

  // RIS
  const risLines = [
    "TY  - JOUR",
    ...names.map((n) => `AU  - ${famGiven(n)}`),
    `TI  - ${meta.title}`,
    `JO  - ${meta.journal}`,
    meta.year != null ? `PY  - ${meta.year}` : "",
    meta.volume != null ? `VL  - ${meta.volume}` : "",
    meta.issue != null ? `IS  - ${meta.issue}` : "",
    // RIS splits the range across two tags rather than punctuating one.
    meta.firstPage != null ? `SP  - ${meta.firstPage}` : "",
    meta.lastPage != null && meta.lastPage !== meta.firstPage ? `EP  - ${meta.lastPage}` : "",
    meta.doi ? `DO  - ${meta.doi.replace(/^https?:\/\/doi\.org\//, "")}` : "",
    "ER  - ",
  ].filter(Boolean);
  const ris = risLines.join("\n");

  return { APA: apa, Chicago: chicago, Harvard: harvard, MLA: mla, BibTeX: bibtex, RIS: ris };
}
