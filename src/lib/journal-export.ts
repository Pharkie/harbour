import type { ColumnDef, FileDef } from "./export-format.js";

// The journal export's vocabulary, in one pure module.
// Spec and research: docs/journal-export.md. The column types and formatters are
// the shared ones in lib/export-format.ts.
//
// WHO THIS IS WRITTEN FOR: whoever has to move the whole back catalogue
// somewhere else, with no access to this codebase and quite possibly no access
// to a developer. The targets are OJS, Janeway, the Internet Archive or a static
// site of PDFs — not a CRM — so the shape is different from the membership
// export: a catalogue, plus a manifest that says which file becomes which.
//
// 🛑 THE MANIFEST IS THE JOIN between this zip and the 626 MB of bytes that do
// not fit in it. Every row carries the storage key AND the path the file should
// become, computed by lib/journal-archive.ts — the same module the export script
// uses to write the tree. That is why the manifest cannot promise a path the
// script would not produce.

const c = (column: string, description: string): ColumnDef => ({ column, description });

/**
 * issues.csv — one row per issue.
 *
 * 🛑 `Year` is derived and the description says so. `journal_issues` has no year
 * column, so the year here is `published_at`'s year in UTC. That is almost
 * certainly right and is not authoritative, and a successor rebuilding
 * citations off it deserves to know which of those two it is.
 */
export const ISSUES_COLUMNS: ColumnDef[] = [
  c("Issue ID", "Harbour's permanent identifier for the issue. articles.csv and file-manifest.csv join on it."),
  c("Volume", "Volume number."),
  c("Number", "Issue number within the volume."),
  c("Year", "⚠ DERIVED from the published date, not stored. Harbour has no year column on an issue — the field was dropped when the journal was imported out of OJS. Right in every case checked, but it is an inference."),
  c("Title", "The issue's title. In this journal it is the journal's own name on every issue; a special number would differ."),
  c("Editors", "Issue editors, as free text in the order printed."),
  c("DOI", "The issue's own DOI, distinct from its articles' DOIs."),
  c("DOI status", "Where that DOI got to with Crossref: registered, submitted, assigned (never deposited), stale or error."),
  c("Published", "Publication date."),
  c("Slug", "The issue's stable URL segment."),
  c("Public URL", "Where the issue was published, on the Harbour instance this came from."),
  c("Articles", "How many articles are in the issue."),
  c("Cover image key", "Where the cover sits in file storage. The bytes are NOT in this zip — see the README."),
  c("Issue PDF key", "Where the full-issue PDF sits in file storage. Also not in this zip."),
  c("Archive folder", "The folder this issue becomes in the file archive, e.g. 'Vol-37-No-2-2026'. Produced by scripts/ops/export-journal-archive.ts."),
];

/**
 * articles.csv — the main file, one row per article.
 *
 * Column order follows the same principle as the membership export: what every
 * target needs first (who, what, where it belongs, what identifies it), then
 * Harbour's own detail. A JATS-native target reads almost none of this — it
 * reads the XML — but a spreadsheet-driven rebuild reads all of it.
 */
export const ARTICLES_COLUMNS: ColumnDef[] = [
  c("Article ID", "Harbour's permanent identifier. authors.csv, citations.csv and file-manifest.csv all join on it."),
  c("Issue ID", "Joins to issues.csv. Blank for an online-first article not yet in an issue."),
  c("Volume", "Volume of the issue it appeared in, repeated so this file is readable on its own."),
  c("Number", "Issue number, same reason."),
  c("Year", "⚠ Derived from the issue's published date — see issues.csv."),
  c("Section", "Editorial section: Editorial, Articles, Book Reviews, and so on."),
  c("Running order", "Position in the issue's table of contents, from 1. ⚠ NOT a stored field — it is the order the journal renders (section order, then creation order), and it is what the numbers on the archive filenames use."),
  c("Title", "Full title, with its original accents and punctuation. The filename in the archive is a flattened ASCII version of this — THIS is the real title."),
  c("Subtitle", "Subtitle where one is recorded separately."),
  c("Authors", "The byline, in printed order, semicolon-separated. One row per author is in authors.csv."),
  c("Abstract", "Abstract, flattened to one line. Blank where the article has none — many older articles do not."),
  c("Keywords", "The author's keywords, semicolon-separated, as the article's JATS file lists them. Blank for about two thirds of the corpus: the scanned back catalogue never had any."),
  c("DOI", "The article's registered DOI."),
  c("DOI status", "registered, submitted, assigned, stale or error."),
  c("Slug", "Stable URL segment."),
  c("Public URL", "Where the article was published, on the Harbour instance this came from. ⚠ This is the URL its DOI currently resolves to — see the Crossref file in this zip."),
  c("Access", "'open' (free to everyone) or 'paywall' (included for members, purchasable otherwise). 527 of the corpus were open at the time this export was designed."),
  c("Published", "Publication date."),
  c("First page", "First printed page. Recovered from the article's own JATS file — see the README. Blank where no usable page number exists (six articles in the back catalogue)."),
  c("Last page", "Last printed page. Blank on a single-page item, and on four articles whose recorded last page was before the first and so was refused rather than published."),
  c("Licence", "Per-article licence URL where one is set, otherwise blank and the journal default applies."),
  c("Reviewed work — title", "For book reviews: the work being reviewed. Structured here; in OJS it was buried in the title. Filled going forward, empty for imported reviews."),
  c("Reviewed work — authors", "Author(s) of the reviewed work."),
  c("Reviewed work — publisher", "Publisher of the reviewed work."),
  c("Reviewed work — year", "Year of the reviewed work."),
  c("Reviewed work — ISBN", "ISBN of the reviewed work."),
  c("Citations", "How many references this article has. The references themselves are in citations.csv."),
  c("PDF path", "The path this article's PDF becomes in the file archive. Blank if no PDF is held."),
  c("JATS path", "The path its JATS XML becomes. JATS is the archival full text and the thing every scholarly platform can ingest."),
  c("HTML path", "The path its display HTML becomes. A rendition of the JATS, not a separate source."),
];

/**
 * authors.csv — ONE ROW PER AUTHOR PER ARTICLE, i.e. the byline.
 *
 * Not one row per person, and the description says so loudly, because the
 * obvious reading of the filename is wrong. A person who wrote nine articles
 * appears nine times with the same Author ID; deduplicate on that column to get
 * the distinct people. This shape was chosen because every import target
 * asks "who wrote this article", and none of them asks "list your authors" —
 * and a file of people with no link to articles would be an orphan.
 */
export const AUTHORS_COLUMNS: ColumnDef[] = [
  c("Article ID", "Joins to articles.csv."),
  c("Author ID", "Harbour's identifier for the person. REPEATS across articles — deduplicate on it to get the distinct authors."),
  c("Position", "Order on the byline, from 1."),
  c("Name", "The name as published."),
  c("Affiliation", "Institutional affiliation as recorded. Often blank — it was not held for most of the back catalogue."),
  c("ORCID", "The author's ORCID iD, where known."),
  c("ORCID authenticated", "Yes only if the author signed in at ORCID and authorised the record themselves. No means it was entered editorially — an assertion about them, not by them. Every imported iD is No."),
  c("Member ID", "The Society member this author is, where they are one. Joins to a person's id in people.json in the membership export — the two archives meet here and nowhere else."),
];

/** citations.csv — one row per reference; the matched ones carry a DOI. */
export const CITATIONS_COLUMNS: ColumnDef[] = [
  c("Article ID", "The citing article. Joins to articles.csv."),
  c("Article DOI", "The citing article's DOI, repeated so this file stands alone."),
  c("Position", "Order in the reference list, from 1."),
  c("Reference", "The reference as printed, flattened to one line. The text is as typed; the columns after the DOI break out what the parser placed."),
  c("Cited DOI", "The DOI of the cited work where it was matched against Crossref. Blank means unmatched, not absent — matching is best-effort."),
  c("Kind", "What sort of work: book, edited_book, chapter, article, magazine_article, thesis, report, web_page, film, conference_paper, unpublished or other. Blank means not classified."),
  c("Title", "The title of the cited work, as typed. Blank where the parser did not place it."),
  c("Container", "The journal or book a part sits in, as typed. Blank for a whole work."),
  c("Year", "The year, as typed."),
  c("Placed", "Yes where the parser placed the titles well enough for the page to show italics and quotes. No means the page shows the text as typed."),
];

/**
 * file-manifest.csv — the join between this zip and the bytes that are not in it.
 *
 * 🛑 This is the file that makes the archive usable without the export script,
 * without this repo and without a developer: it holds the opaque storage key and
 * the human-readable path side by side, so somebody with the uploads backup and
 * a spreadsheet can do the rename with a shell one-liner.
 */
export const MANIFEST_COLUMNS: ColumnDef[] = [
  c("Storage key", "Where the file sits in Harbour's storage today, e.g. 'journal/<id>/pdf.pdf'. Opaque on purpose — it is a database key, not a name."),
  c("Archive path", "What it should be renamed to: 'Existential-Analysis/Vol-37-No-2-2026/01 Title - Author.pdf'. THIS RENAME IS THE WHOLE POINT — without it the archive is thousands of unopenable blobs."),
  c("PKP path", "The same file's place in the layout pkp/articleImporter expects (volume/issue/article/version). Only filled for the files that importer takes: one JATS and one PDF per article, plus issue covers."),
  c("Kind", "article-pdf, article-jats, article-html, issue-cover or issue-pdf."),
  c("Format", "The stored format label."),
  c("MIME type", "Content type as recorded."),
  c("Size (bytes)", "Size on the server. Blank where it was never recorded. Sum this column to know how much the byte archive will be before you fetch it."),
  c("Article ID", "The article it belongs to. Blank for issue-level files."),
  c("Issue ID", "The issue it belongs to."),
  c("Title", "The article title, or the issue label, in full and unflattened — so a row can be identified without joining."),
];

/**
 * Every file in the journal archive, in README order.
 *
 * One definition, three outputs: what gets written, what the README lists, and
 * what reference/data-dictionary.csv describes. A file cannot ship undocumented
 * and a column cannot be described wrongly, which is the same guarantee the
 * membership export makes.
 */
export const JOURNAL_EXPORT_FILES: FileDef[] = [
  { path: "issues.csv", purpose: "One row per issue: volume, number, editors, DOI, and the folder it becomes in the file archive.", columns: ISSUES_COLUMNS },
  { path: "articles.csv", purpose: "THE catalogue. One row per article, with its authors, abstract, DOI, access and the paths of its files.", columns: ARTICLES_COLUMNS },
  { path: "authors.csv", purpose: "The bylines — one row per author per article, with ORCID iDs and whether each was verified by the author.", columns: AUTHORS_COLUMNS },
  { path: "citations.csv", purpose: "Every reference in every article, with the DOI where one was matched.", columns: CITATIONS_COLUMNS },
  { path: "file-manifest.csv", purpose: "Storage key → the name each file should become. The join between this zip and the 626 MB of PDFs and XML that are not in it.", columns: MANIFEST_COLUMNS },
];

/** Article URL on the instance this export came from. Matches services/doi.ts,
 *  which is what the DOIs were deposited against — see lib/crossref-urls.ts. */
export const articleUrl = (base: string, slug: string): string => `${base.replace(/\/+$/, "")}/journal/${slug}`;
export const issueUrl = (base: string, slug: string): string => `${base.replace(/\/+$/, "")}/journal/issues/${slug}`;

/**
 * What Harbour cannot supply, stated once and rendered into the README.
 *
 * 🛑 These are NOT bugs and they are not fixable from here — they are the shape
 * of the data after the OJS import, and a successor WILL discover each of them
 * the hard way if the export stays quiet. Where the information exists somewhere
 * else, that is said too: "not held" and "held in the other repository" are very
 * different answers to somebody trying to rebuild a citation.
 */
export const KNOWN_GAPS: { gap: string; detail: string }[] = [
  {
    gap: "Ten articles have no page range, and that is deliberate",
    detail:
      "Page numbers ARE in articles.csv, recovered from each article's own JATS file. Ten of them are blank on purpose: six record a first page of 0, which does not exist in print, and four record a last page before the first. Both come from the page-offset mapping used on the early scanned volumes. A blank is a gap you can fill from the printed issue; a wrong page number is one you would have no reason to doubt.",
  },
  { gap: "No per-article language", detail: "Not held. The corpus is English apart from occasional quotation." },
  {
    gap: "Multilingual metadata was flattened on import",
    detail: "Where OJS held a title or abstract in more than one language, one locale survived, preferring English. The others are not recoverable from Harbour.",
  },
  {
    gap: "No year column on an issue",
    detail: "The Year column in issues.csv and articles.csv is derived from the published date. Treat it as an inference, not as a stored fact.",
  },
  {
    gap: "One version per article",
    detail: "Harbour holds a single version of each article. There is no revision history to export, so the pkp layout emits version 1 for everything.",
  },
];
