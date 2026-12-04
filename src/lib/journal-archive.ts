import { JOURNAL_TITLE } from "./org.js";

// ─────────────────────────────────────────────────────────────────────────────
// THE JOURNAL'S DIRECTORY TREE, DEFINED ONCE, IN BOTH DIRECTIONS.
//
// 🛑 WHY THIS IS ONE MODULE AND NOT THREE. The trees are read and written by
// three different jobs:
//
//   WRITE  services/journal-export.ts — the admin zip's readable tree, and the
//          file manifest naming each file's place in it and in the pkp tree.
//   WRITE  scripts/ops/export-journal-archive.ts — the pkp tree OJS imports.
//          If the manifest and the script disagree, the manifest is a lie and
//          nobody finds out until somebody tries to follow it.
//   READ   the new-issue importer — the pipeline in pharkie-ojs-plugins emits an
//          issue as a folder, and Harbour ingests it.
//
// Rendering and parsing sit next to each other on purpose: a round-trip test
// (tests/unit/journal-archive.test.ts) asserts parse(render(x)) === x for the
// pkp tree, which the script checks again on every run.
//
// Everything here is PURE — no DB, no env, no fs — because the admin bundle
// shows the manifest and a Node script writes the files.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The trees, and who eats each one.
 *
 * `harbour`  — human-readable: "Vol-37-No-2-2026/01 Title - Author.pdf". The
 *              admin export's zip, and the one the file manifest describes.
 * `pkp`      — what pkp/articleImporter expects: `volume#/issue#/article#/version#`
 *              holding exactly one .xml and one .pdf (quoted at PKP_LAYOUT_NOTE
 *              below). Written by the OJS script, and named in the manifest
 *              beside each file.
 * `pipeline` — READ only: what backfill/html_pipeline emits, which the new-issue
 *              importer ingests: one flat folder
 *              per issue named `<volume>.<number>`, files `NN-slug.jats.xml`,
 *              `NN-slug.pdf`, `NN-slug.galley.html`, plus `toc.json`.
 *
 * 🛑 `pipeline` IS FLAT, not `volume/issue/article/`: one directory per issue,
 * with the running order carried in the FILENAME rather than in a directory
 * level. The shape is not shared; the vocabulary is — issue, running order,
 * title slug, {JATS, PDF, HTML} — which is what this module actually unifies.
 */
export type ArchiveLayoutName = "harbour" | "pkp" | "pipeline";
/** The trees Harbour writes. */
export type WrittenLayout = Exclude<ArchiveLayoutName, "pipeline">;
/** The trees Harbour reads back. */
export type ReadLayout = Exclude<ArchiveLayoutName, "harbour">;

/**
 * Quoted from the README of https://github.com/pkp/articleImporter. Kept as a
 * string so the constraint travels with the code that implements it and can be
 * re-checked against the source rather than recalled.
 */
export const PKP_LAYOUT_NOTE =
  "pkp/articleImporter expects xml/volume#/issue#/article#/version#, with exactly one .xml " +
  "and exactly one .pdf in the version directory, and an optional cover.(jpg|jpeg|png|tif|tiff) " +
  "in the issue# directory. Numeric folder names are read as numbers.";

// ─── Identities ──────────────────────────────────────────────────────────────

/**
 * An issue, as the tree needs to know it.
 *
 * 🛑 `year` is DERIVED, and every consumer has to be told so. `journal_issues`
 * has no year column, so the year in a folder name comes from `published_at`
 * and is only as good as that date. The data dictionary says the same thing
 * about the CSV column.
 */
export type IssueIdentity = {
  volume: number | null;
  number: number | null;
  /** From `published_at`, in UTC. Null when the issue has no published date. */
  year: number | null;
  /** `journal_issues.slug`, the fallback when volume/number are missing. */
  slug: string;
};

/** An article, as the tree needs to know it. */
export type ArticleIdentity = {
  /**
   * 1-based running order in the issue's table of contents.
   *
   * 🛑 NOT a database column — `journal_articles` has no position. The order is
   * `journal_sections.position ASC NULLS LAST, journal_articles.created_at ASC`,
   * which is what `getIssueWithToc` in services/journal.ts uses to render the
   * TOC. The export must sort the same way or the numbers in the filenames
   * disagree with the numbers on the website and in the issue PDF.
   */
  order: number;
  /** How many digits to pad `order` to, so a directory listing sorts correctly. */
  orderWidth?: number;
  title: string;
  /** Author display names in byline order. */
  authors: string[];
  /** `journal_articles.slug`. */
  slug: string;
};

/** The renditions Harbour holds per article (article_galleys.format). */
export type ArticleFileKind = "pdf" | "jats" | "html";
/** The two issue-level files (cover image, full-issue PDF). */
export type IssueFileKind = "cover" | "issue-pdf";

// ─── ASCII, the hard way ─────────────────────────────────────────────────────

/**
 * Characters that survive Unicode normalisation and still are not ASCII.
 *
 * 🛑 NFD/NFKD is not enough, and this is the trap. `"ä".normalize("NFD")` is
 * "a" + a combining diaeresis, so stripping combining marks leaves "a". But
 * `"ø".normalize("NFD")` is still "ø" — a stroke is part of the letter, not a
 * combining mark — and the same goes for æ, ß, ł, đ, þ and ı. Normalise-and-strip
 * alone would silently drop them, turning "Søren Kierkegaard" into "Sren".
 *
 * Every character below occurs in the real corpus (the non-ASCII code points in
 * `journal_articles.title` and `journal_authors.name` on prod) or is its obvious
 * counterpart.
 */
const NON_DECOMPOSING: Record<string, string> = {
  æ: "ae", Æ: "AE", œ: "oe", Œ: "OE",
  ø: "o", Ø: "O", ß: "ss", ẞ: "SS",
  ł: "l", Ł: "L", đ: "d", Đ: "D", ð: "d", Ð: "D",
  þ: "th", Þ: "Th", ı: "i", İ: "I", ŋ: "ng", Ŋ: "Ng",
  ħ: "h", Ħ: "H", ŧ: "t", Ŧ: "T", ĸ: "k",
};

/**
 * Typographic punctuation → the ASCII a 2009 unzip can read.
 *
 * Titles in this corpus are typeset, so they carry curly quotes, en dashes and
 * ellipses. These are not decoration to be dropped — an ellipsis stripped to
 * nothing runs two words together.
 */
const PUNCTUATION: Record<string, string> = {
  "‘": "'", "’": "'", "‚": "'", "‛": "'",
  "“": '"', "”": '"', "„": '"', "‟": '"',
  "‐": "-", "‑": "-", "‒": "-", "–": "-", "—": "-", "―": "-",
  "…": "...", "•": "-", "·": "-", " ": " ", " ": " ", " ": " ",
  "×": "x", "⁄": "/", "′": "'", "″": '"',
};

/**
 * Anything → printable ASCII, losing as little meaning as possible.
 *
 * 🛑 This exists because of a real failure, not fussiness: the `unzip` shipped
 * with macOS is Info-ZIP 6.00 (2009). It ignores the UTF-8 filename flag and
 * REFUSES to extract a non-ASCII entry — "Illegal byte sequence". lib/zip.ts
 * therefore rejects such paths outright, and this is what callers run first.
 *
 * FILE CONTENT IS NOT TOUCHED. Titles, abstracts and author names stay UTF-8
 * everywhere they are data — in the CSVs, in the JATS, in the README. Only the
 * PATH is flattened, and articles.csv carries the real name against the path so
 * nothing is actually lost.
 */
export function toAscii(input: string): string {
  let out = "";
  for (const ch of input) {
    const mapped = NON_DECOMPOSING[ch] ?? PUNCTUATION[ch];
    if (mapped !== undefined) {
      out += mapped;
      continue;
    }
    if (ch >= "\x20" && ch <= "\x7e") {
      out += ch;
      continue;
    }
    // Decompose and drop the combining marks: "é" → "e", "ū" → "u", "č" → "c".
    // NFKD rather than NFD so ligatures and compatibility forms fold too ("ﬁ" →
    // "fi"), which is what a filename wants.
    const folded = ch.normalize("NFKD").replace(/\p{M}+/gu, "");
    for (const c of folded) {
      const m = NON_DECOMPOSING[c] ?? PUNCTUATION[c];
      if (m !== undefined) out += m;
      else if (c >= "\x20" && c <= "\x7e") out += c;
      // Anything still not ASCII (CJK, emoji, symbols with no Latin sense) is
      // dropped rather than transliterated into noise. The full string is in
      // articles.csv.
    }
  }
  return out;
}

/**
 * Windows and POSIX both refuse things, and a successor may well be on Windows.
 *
 * `< > : " / \ | ? *` are illegal in a Windows filename, and 821 of the 1,422
 * article titles on prod contain at least one of them (mostly the colon in a
 * subtitle, and question marks). Control characters are illegal everywhere.
 */
// eslint-disable-next-line no-control-regex -- control characters are exactly what this strips: they are illegal in a filename on every filesystem.
const ILLEGAL = /[<>:"/\\|?*\x00-\x1f\x7f]/g;

/** CON, PRN, AUX, NUL, COM1-9, LPT1-9 — still reserved on Windows, with or
 *  without an extension. A file called "AUX.pdf" cannot be created there. */
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * One path component: legal, trimmed, and capped.
 *
 * The cap is a word-boundary truncation rather than a hard slice, so a long
 * title ends on a word instead of mid-syllable. The name is ASCII (see toAscii),
 * so `maxLen` characters is also bytes.
 */
export function safeSegment(input: string, maxLen = 80): string {
  let s = toAscii(input)
    // `< > : " / \ | ? *` are illegal in a Windows filename, and 821 of the
    // 1,422 real titles contain at least one — overwhelmingly the colon before a
    // subtitle.
    .replace(ILLEGAL, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (s.length > maxLen) {
    const cut = s.slice(0, maxLen);
    const lastSpace = cut.lastIndexOf(" ");
    // Back off to the last word boundary, unless that would throw away most of
    // the budget (a single very long word).
    s = lastSpace > maxLen * 0.5 ? cut.slice(0, lastSpace) : cut;
  }

  // Trailing dots and spaces are silently stripped by Windows, which turns
  // "Vol-1." into "Vol-1" behind your back; a leading dot hides the file on
  // Unix; a leading hyphen makes the name look like a flag to every CLI tool
  // that will ever be pointed at this archive.
  s = s.replace(/^[.\-\s]+/, "").replace(/[.\s]+$/, "").replace(/\s*-\s*$/, "").trim();

  if (RESERVED.test(s)) s = `${s}_`;
  return s;
}

// ─── Byline ──────────────────────────────────────────────────────────────────

/**
 * The author part of a filename: enough to recognise the article, not the byline.
 *
 * Three or more authors become "First et al" because the point of the name is
 * recognition in a file listing, not citation. articles.csv carries every author
 * in byline order, which is where a reader should be looking for the full list.
 */
export function bylineForFilename(authors: readonly string[], maxLen = 40): string {
  const names = authors.map((a) => a.trim()).filter(Boolean);
  if (!names.length) return "";

  // 🛑 Prefer a shorter TRUE form over a truncated one. "Martha Van Rensselar
  // and Ana Lee Holloway" is 41 characters, and a plain truncation gives
  // "…and Ana Lee" — which does not read as an abbreviation, it reads as
  // somebody's name, wrongly. Falling back to "et al" says the same thing
  // and says it honestly.
  const candidates =
    names.length === 1
      ? [names[0]!]
      : names.length === 2
        ? [`${names[0]} and ${names[1]}`, `${names[0]} et al`]
        : [`${names[0]} et al`];

  for (const candidate of candidates) {
    const capped = safeSegment(candidate, maxLen);
    // Untruncated iff capping at the budget gives the same string as not capping.
    if (capped && capped === safeSegment(candidate, 512)) return capped;
  }
  // A single name longer than the budget: truncate, because there is no shorter
  // true form available.
  return safeSegment(candidates[candidates.length - 1]!, maxLen);
}

// ─── Layout: harbour (human-readable) ────────────────────────────────────────

/** Extension per rendition. JATS is `.xml`: it is XML, and calling it `.jats`
 *  would stop every tool on a successor's machine from opening it. */
const ARTICLE_EXT: Record<ArticleFileKind, string> = { pdf: "pdf", jats: "xml", html: "html" };

/** The top folder: the journal's name, not the Society's. Defaulted from
 *  lib/org.ts so a fork changes one constant rather than this file. */
export const journalDirName = (title: string = JOURNAL_TITLE): string => safeSegment(title, 60).replace(/\s+/g, "-");

/**
 * "Vol-37-No-2-2026", and the fallbacks when a field is missing.
 *
 * Prod has volume, number and published_at on all 69 issues, but the schema
 * allows all three to be null, so the fallbacks are real code rather than
 * defensive noise: slug, then a last-resort constant, because a folder name is
 * not allowed to be empty.
 */
export function harbourIssueDir(issue: IssueIdentity): string {
  const parts: string[] = [];
  if (issue.volume != null) parts.push(`Vol-${issue.volume}`);
  if (issue.number != null) parts.push(`No-${issue.number}`);
  if (issue.year != null) parts.push(String(issue.year));
  if (parts.length) return parts.join("-");
  return safeSegment(issue.slug, 60).replace(/\s+/g, "-") || "Undated-issue";
}

/** "01 Title - Author" — the basename all three renditions share. */
export function harbourArticleBase(article: ArticleIdentity): string {
  const n = String(article.order).padStart(article.orderWidth ?? 2, "0");
  const title = safeSegment(article.title, 80) || safeSegment(article.slug, 80) || "Untitled";
  const author = bylineForFilename(article.authors, 40);
  return author ? `${n} ${title} - ${author}` : `${n} ${title}`;
}

// ─── Layout: pkp/articleImporter ─────────────────────────────────────────────
//
// `volume#/issue#/article#/version#`, one .xml and one .pdf inside. The article
// number is the running order and the version is always 1 — Harbour holds one
// version of each article, which is the only honest thing to emit.
//
// 🛑 The HTML galley is deliberately NOT written in this layout. The importer
// wants EXACTLY ONE .xml and ONE .pdf per version directory, and it treats other
// files as dependent assets; a display galley OJS would regenerate anyway is not
// worth risking the import over. The HTML is in the harbour layout and in the
// metadata zip's manifest.

const PKP_VERSION = 1;

export function pkpIssueDir(issue: IssueIdentity): string {
  // Numeric folder names, as the importer reads them as numbers. Null volume or
  // number cannot be expressed in this layout at all, so it falls back to 0 and
  // the export script reports it rather than writing a folder that lies.
  return `${issue.volume ?? 0}/${issue.number ?? 0}`;
}

/** The XLink namespace. The URI is what makes an attribute an XLink attribute;
 *  the prefix bound to it is arbitrary, which is the whole problem below. */
const XLINK_NS = "http://www.w3.org/1999/xlink";

/** The XLink global attributes. A closed set, which is what makes the rewrite
 *  below a rename of known names rather than a search-and-replace over XML. */
const XLINK_ATTRS = "href|type|role|arcrole|title|show|actuate";

/**
 * Bind the XLink namespace to the prefix `xlink`, for the pkp layout only.
 *
 * 🛑 WITHOUT IT, WHOLE ARTICLES ARE LOST (docs/journal-export-proof.md).
 * Harbour's stored JATS is generated by `pipe3_generate_jats.py` in
 * `pharkie-ojs-plugins`, which uses Python's ElementTree; ElementTree invents
 * `ns0` for any namespace whose prefix it was not told, so some files in the
 * corpus declare `xmlns:ns0="http://www.w3.org/1999/xlink"` and write
 * `ns0:href` on their `<graphic>`. That is perfectly valid XML — the URI is the
 * identity and the prefix is not — and every conforming reader treats it as
 * `xlink:href`.
 *
 * `pkp/articleImporter` is not one of those readers. It does
 *
 *     $asset->getAttribute('xlink:href')          // parsers/jats/PublicationParser.php:241
 *
 * which matches the literal QUALIFIED NAME, so on an `ns0:`-prefixed file it
 * returns the empty string. The next line builds the dependent file's path as
 * `dirname($metadataFile) . "/" . ""` — which is the version DIRECTORY — and
 * `file_exists()` on a directory is true, so it tries to open it as a file and
 * throws. The ARTICLE fails, not just its figure, and the importer's CLI still
 * exits 0. Only files carrying a `<graphic>` or `<asset>` are exposed.
 *
 * 🛑 IT IS APPLIED ONLY IN THE `pkp` LAYOUT, and that is the whole design.
 * The `harbour` layout and the admin zip stay byte-identical to storage (same
 * SHA-256 — docs/journal-export.md asserts it and an integration test holds it),
 * because that tree is the archive. The pkp tree is not an archive: it already
 * drops the HTML galleys and the full-issue PDF because the importer has nowhere
 * to put them. It is a rendering FOR ONE CONSUMER, and rendering for a consumer
 * that reads prefixes literally means writing the prefix it reads.
 *
 * The rewrite is deliberately narrow: it fires only when the document declares
 * the XLink URI under some other prefix AND does not already use `xlink`, and it
 * renames only that prefix in front of the seven XLink attribute names. Returns
 * the input unchanged in every other case.
 */
export function normaliseXlinkPrefix(xml: string): { xml: string; changed: boolean } {
  const declaration = new RegExp(`\\sxmlns:([A-Za-z_][\\w.-]*)\\s*=\\s*(["'])${XLINK_NS}\\2`);
  const m = declaration.exec(xml);
  const prefix = m?.[1];
  if (!prefix || prefix === "xlink") return { xml, changed: false };
  // Refuse rather than produce a document with two prefixes for one namespace
  // and no way to tell which the reader will pick.
  if (/\sxmlns:xlink\s*=/.test(xml)) return { xml, changed: false };

  const esc = prefix.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");
  const out = xml
    .replace(new RegExp(`(\\sxmlns:)${esc}(\\s*=)`, "g"), "$1xlink$2")
    // Attribute-name position only: whitespace, the prefix, one of the seven
    // XLink names, then `=`. Text content is not an attribute name, so a stray
    // "ns0:href" in a sentence is not matched unless it is also followed by `=`
    // after whitespace — which is why the name list is closed rather than `\w+`.
    .replace(new RegExp(`(\\s)${esc}:(${XLINK_ATTRS})(\\s*=)`, "g"), "$1xlink:$2$3");
  return { xml: out, changed: out !== xml };
}

// ─── Layout: the pipeline's own output (the READ direction) ──────────────────
//
// What backfill/html_pipeline writes, e.g. private/backfill/output/37.2/:
//
//   37.2/
//     toc.json
//     01-editorial.jats.xml
//     01-editorial.pdf
//     01-editorial.galley.html
//     01-editorial.post.html          ← intermediate, not ingested
//     01-editorial.raw.html           ← intermediate, not ingested
//     05-...-fig1.jpg                 ← figure asset
//     doi_matches.json
//
// The new-issue importer walks this shape. The intermediates are listed here so
// the reader can ignore them by name rather than by guessing at "the biggest
// html file", which is how an importer ends up storing a debug artefact.

/** Files the pipeline writes that are working state, not publishable renditions. */
export const PIPELINE_INTERMEDIATE_SUFFIXES = [".raw.html", ".post.html"] as const;

/** `NN-slug.<what>` → the rendition, or null when it is an intermediate/asset. */
export function pipelineFileKind(filename: string): ArticleFileKind | null {
  if (PIPELINE_INTERMEDIATE_SUFFIXES.some((s) => filename.endsWith(s))) return null;
  if (filename.endsWith(".jats.xml")) return "jats";
  if (filename.endsWith(".galley.html")) return "html";
  if (filename.endsWith(".pdf")) return "pdf";
  return null;
}

// ─── Rendering ───────────────────────────────────────────────────────────────

/** Where an article's rendition goes, relative to the archive root. */
export function articlePath(
  layout: WrittenLayout,
  issue: IssueIdentity,
  article: ArticleIdentity,
  kind: ArticleFileKind,
  opts: { journalDir?: string } = {},
): string {
  switch (layout) {
    case "harbour": {
      const root = opts.journalDir ?? journalDirName();
      return `${root}/${harbourIssueDir(issue)}/${harbourArticleBase(article)}.${ARTICLE_EXT[kind]}`;
    }
    case "pkp": {
      // article#/version#, and the filenames are generic on purpose: the
      // importer identifies files by extension, and the metadata it reads comes
      // from inside the JATS rather than from the name.
      const name = kind === "jats" ? "jats.xml" : "article.pdf";
      return `${pkpIssueDir(issue)}/${article.order}/${PKP_VERSION}/${name}`;
    }
  }
}

/** Where an issue-level file goes. `ext` comes from the stored key, not a guess. */
export function issueFilePath(
  layout: WrittenLayout,
  issue: IssueIdentity,
  kind: IssueFileKind,
  ext: string,
  opts: { journalDir?: string } = {},
): string {
  const clean = ext.replace(/^\./, "").toLowerCase() || "bin";
  switch (layout) {
    case "harbour": {
      const root = opts.journalDir ?? journalDirName();
      const dir = harbourIssueDir(issue);
      // "(complete issue)" rather than "issue.pdf": in a folder of per-article
      // PDFs, the one that is the whole thing has to say so.
      const name = kind === "cover" ? `cover.${clean}` : `${dir} (complete issue).${clean}`;
      return `${root}/${dir}/${name}`;
    }
    case "pkp":
      // The importer only recognises a cover, and only in the issue# folder.
      // There is nowhere in that layout for a full-issue PDF, so the export
      // script drops it and says so rather than inventing a path.
      return kind === "cover" ? `${pkpIssueDir(issue)}/cover.${clean}` : "";
  }
}

// ─── Parsing (the inverse) ───────────────────────────────────────────────────

/**
 * What a path in the tree says about itself. `slugHint` is a hint: the
 * authoritative metadata is the JATS file itself.
 */
export type ParsedArchivePath = {
  layout: ReadLayout;
  volume: number | null;
  number: number | null;
  order: number | null;
  kind: ArticleFileKind | IssueFileKind | null;
  slugHint?: string;
};

const num = (s: string | undefined): number | null => {
  if (!s) return null;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : null;
};

/**
 * Read a path back. Returns null when it does not belong to the layout, which is
 * how a caller walking a directory skips `toc.json`, `.DS_Store` and its own
 * README rather than half-parsing them.
 */
export function parseArchivePath(layout: ReadLayout, path: string): ParsedArchivePath | null {
  const parts = path.replace(/\\/g, "/").replace(/^\/+/, "").split("/").filter(Boolean);
  if (!parts.length) return null;
  const file = parts[parts.length - 1]!;

  switch (layout) {
    case "pkp": {
      // volume/issue/article/version/file
      if (/^cover\.[a-z0-9]+$/i.test(file)) {
        return { layout, volume: num(parts[parts.length - 3]), number: num(parts[parts.length - 2]), order: null, kind: "cover" };
      }
      if (parts.length < 5) return null;
      const [volume, number, order] = [num(parts[parts.length - 5]), num(parts[parts.length - 4]), num(parts[parts.length - 3])];
      if (volume == null || number == null || order == null) return null;
      const kind: ArticleFileKind | null = file.endsWith(".xml") ? "jats" : file.endsWith(".pdf") ? "pdf" : null;
      if (!kind) return null;
      return { layout, volume, number, order, kind };
    }

    case "pipeline": {
      const dir = parts[parts.length - 2];
      const d = dir ? /^(\d+)\.(\d+)$/.exec(dir) : null;
      const volume = d ? num(d[1]) : null;
      const number = d ? num(d[2]) : null;
      if (/^cover\.[a-z0-9]+$/i.test(file)) return { layout, volume, number, order: null, kind: "cover" };
      if (/^issue\.pdf$/i.test(file)) return { layout, volume, number, order: null, kind: "issue-pdf" };
      const kind = pipelineFileKind(file);
      if (!kind) return null;
      const m = /^(\d+)-(.+?)\.(jats\.xml|galley\.html|pdf)$/i.exec(file);
      if (!m) return null;
      return { layout, volume, number, order: num(m[1]), kind, slugHint: m[2] };
    }
  }
}

// ─── Collisions ──────────────────────────────────────────────────────────────

/**
 * Make a path unique within an archive, by suffixing " (2)", " (3)"…
 *
 * In the harbour layout the running order already makes collisions impossible
 * within an issue, and in the pkp layout every article has its own directory. So
 * this should never fire — which is exactly why it exists rather than being
 * assumed away. lib/zip.ts refuses a duplicate entry outright and the filesystem
 * silently overwrites one, and losing an article to a silent overwrite is the
 * worst failure this archive has available to it.
 */
export function uniquePath(path: string, taken: Set<string>): string {
  if (!taken.has(path)) {
    taken.add(path);
    return path;
  }
  const dot = path.lastIndexOf(".");
  const slash = path.lastIndexOf("/");
  const [stem, ext] = dot > slash ? [path.slice(0, dot), path.slice(dot)] : [path, ""];
  for (let n = 2; n < 1000; n++) {
    const candidate = `${stem} (${n})${ext}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
  throw new Error(`journal-archive: cannot make "${path}" unique`);
}
