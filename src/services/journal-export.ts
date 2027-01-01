import { asc, eq, getTableColumns, isNotNull } from "drizzle-orm";

import { db } from "../db/client.js";
import {
  appSettings,
  articleAuthors,
  articleGalleys,
  journalArticles,
  journalAuthors,
  journalIssueEditors,
  journalIssues,
  journalSections,
} from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { normaliseOrcid } from "../lib/orcid.js";
import { DOI_PREFIX, JOURNAL_ISSN_ONLINE, JOURNAL_ISSN_PRINT, ORG_CONTACT_EMAIL } from "../lib/org.js";
import { assertSection, assertSuperadmin, type Actor } from "./authz.js";
import { toCsv } from "./exports.js";
import { buildJournalReadme } from "./journal-export-readme.js";
import { bylineName } from "./article-byline.js";
import {
  articleResourceUrl,
  groupByPrefix,
  issueResourceUrl,
  splitCrossrefUrlFiles,
  type CrossrefUrlRow,
} from "../lib/crossref-urls.js";
import { JOURNAL_EXPORT_FILES, articleUrl, issueUrl } from "../lib/journal-export.js";
import {
  DATA_DICTIONARY_HEADER,
  dataDictionaryRows,
  isoDate,
  oneLine,
  plain,
  yesNo,
  type FileDef,
} from "../lib/export-format.js";
import { type ZipEntry } from "../lib/zip.js";
import { readReferences } from "./journal-citation-fields.js";
import {
  articlePath,
  harbourIssueDir,
  issueFilePath,
  journalDirName,
  uniquePath,
  type ArticleFileKind,
  type ArticleIdentity,
  type IssueIdentity,
} from "../lib/journal-archive.js";

// Exporting the journal so it can live somewhere that isn't Harbour.
// Spec + reasoning: docs/journal-export.md. The Crossref bulk URL update rows
// (lib/crossref-urls.ts) protect the one thing that cannot be fixed after
// the fact.

/**
 * DOI statuses Crossref actually knows about.
 *
 * `assigned` has never been deposited, so Crossref has no record to re-point and
 * the line would be rejected. `error` failed on the way out and may or may not
 * have landed — including it by default risks a file that fails as a whole, so
 * it is opt-in. `stale` IS registered (it just needs a metadata re-deposit), and
 * `submitted` has been accepted into a batch, so both belong in the file.
 */
const DEPOSITED: ReadonlyArray<"registered" | "stale" | "submitted"> = ["registered", "stale", "submitted"];
const DEPOSITED_OR_DOUBTFUL = [...DEPOSITED, "error"] as const;

export type CrossrefUrlExport = {
  articles: CrossrefUrlRow[];
  issues: CrossrefUrlRow[];
  /**
   * DOIs that exist on a row but are NOT in the file, by status.
   *
   * 🛑 Counted, never silently dropped. `doi_status` is nullable (the dev seed
   * leaves it null on its DOIs), and an `inArray` filter excludes NULL, so
   * those rows would vanish without appearing in the summary. A DOI missing
   * from a bulk update is a DOI left pointing at a dead host.
   */
  skipped: { status: string; count: number }[];
};

/**
 * Every DOI the Society has registered, paired with where it should resolve to
 * under `baseUrl`.
 *
 * 🛑 The two URL shapes are copied from the deposit itself
 * (`services/doi.ts` builds `${BASE_URL}/journal/${slug}` for an article and
 * `${BASE_URL}/journal/issues/${slug}` for an issue). They must keep matching:
 * a bulk update that invents a different path silently re-points every DOI at a
 * 404. `tests/unit/crossref-urls.test.ts` pins them against doi.ts's own output
 * rather than against a string typed here.
 *
 * Issue DOIs are included because they are the easy ones to forget — they are
 * registered separately, they are not in the article list, and nothing else in
 * the codebase enumerates them.
 */
export async function crossrefUrlRows(
  actor: Actor,
  baseUrl: string,
  opts: { includeErrored?: boolean } = {},
): Promise<CrossrefUrlExport> {
  assertSection(actor, "journal", "read");

  const statuses = opts.includeErrored ? DEPOSITED_OR_DOUBTFUL : DEPOSITED;

  // Every row that HAS a DOI, with its status — the filtering happens here in
  // TypeScript rather than in SQL so that what was excluded is knowable. A
  // WHERE clause that drops rows can't also report them, and this corpus is
  // ~1,500 rows, so there is nothing to gain by pushing the filter down.
  const [articleRows, issueRows] = await Promise.all([
    db
      .select({ doi: journalArticles.doi, slug: journalArticles.slug, status: journalArticles.doiStatus })
      .from(journalArticles)
      .where(isNotNull(journalArticles.doi))
      .orderBy(asc(journalArticles.doi)),
    db
      .select({ doi: journalIssues.doi, slug: journalIssues.slug, status: journalIssues.doiStatus })
      .from(journalIssues)
      .where(isNotNull(journalIssues.doi))
      .orderBy(asc(journalIssues.doi)),
  ]);

  const included = new Set<string>(statuses);
  const skippedCounts = new Map<string, number>();
  const take = (
    rows: { doi: string | null; slug: string; status: string | null }[],
    url: (slug: string) => string,
  ): CrossrefUrlRow[] => {
    const out: CrossrefUrlRow[] = [];
    for (const r of rows) {
      if (!r.doi) continue;
      // A null status is treated exactly like `assigned`: nothing has been
      // deposited, so Crossref has no record to re-point.
      const status = r.status ?? "(no status)";
      if (included.has(status)) out.push({ doi: r.doi, url: url(r.slug) });
      else skippedCounts.set(status, (skippedCounts.get(status) ?? 0) + 1);
    }
    return out;
  };

  return {
    articles: take(articleRows, (slug) => articleResourceUrl(baseUrl, slug)),
    issues: take(issueRows, (slug) => issueResourceUrl(baseUrl, slug)),
    skipped: [...skippedCounts].map(([status, count]) => ({ status, count })).sort((a, b) => b.count - a.count),
  };
}

// ─── The archive plan ────────────────────────────────────────────────────────
//
// 🛑 ONE QUERY, TWO CONSUMERS. The metadata zip's file-manifest.csv promises a
// path for every file; scripts/ops/export-journal-archive.ts writes the files at
// those paths. If those two were built from separate queries they would drift,
// and the failure mode is silent: a manifest that names a file the archive does
// not contain is worse than no manifest, because it is believed.
//
// So both call buildArchivePlan(). The paths come from lib/journal-archive.ts,
// which is also what the new-issue importer reads with — same vocabulary, both
// directions.

export type ArchiveFileRole = "article-pdf" | "article-jats" | "article-html" | "issue-cover" | "issue-pdf";

export type PlannedFile = {
  storageKey: string;
  role: ArchiveFileRole;
  format: string;
  mime: string;
  sizeBytes: number | null;
  articleId: string | null;
  issueId: string;
  /** Full, unflattened — the archive path is a lossy ASCII rendering of it. */
  title: string;
  /** Human-readable layout. Always present. */
  archivePath: string;
  /** pkp/articleImporter layout. Empty where that layout has no home for the file. */
  pkpPath: string;
};

export type PlannedArticle = {
  id: string;
  identity: ArticleIdentity;
  issueId: string | null;
  sectionTitle: string | null;
  subtitle: string | null;
  abstract: string | null;
  doi: string | null;
  doiStatus: string | null;
  access: string;
  license: string | null;
  publishedAt: Date | null;
  firstPage: number | null;
  lastPage: number | null;
  keywords: string[] | null;
  reviewedWorkTitle: string | null;
  reviewedWorkAuthors: string | null;
  reviewedWorkPublisher: string | null;
  reviewedWorkYear: number | null;
  reviewedWorkIsbn: string | null;
  citationCount: number;
  /** Archive paths per rendition, "" where the galley does not exist. */
  paths: Record<ArticleFileKind, string>;
};

export type PlannedIssue = {
  id: string;
  identity: IssueIdentity;
  title: string | null;
  editors: string | null;
  doi: string | null;
  doiStatus: string | null;
  publishedAt: Date | null;
  coverImageKey: string | null;
  pdfFileKey: string | null;
  articles: PlannedArticle[];
};

export type ArchivePlan = {
  issues: PlannedIssue[];
  /** Articles with no issue (online-first). Rare. */
  orphanArticles: PlannedArticle[];
  files: PlannedFile[];
  authors: { articleId: string; authorId: string; position: number; name: string; affiliation: string | null; orcid: string | null; orcidAuthenticated: boolean; memberId: string | null }[];
  citations: { articleId: string; position: number; rawText: string; doi: string | null; kind: string | null; placed: boolean; title: string; container: string; year: string }[];
  /** The archive's top folder in the human layout, e.g. "Existential-Analysis". */
  journalDir: string;
};

/** Extension from a storage key, so the archive keeps the real one rather than
 *  assuming .jpg for every cover. */
const extOf = (key: string, fallback: string): string => {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(key);
  return m ? m[1]!.toLowerCase() : fallback;
};

const GALLEY_ROLE: Record<string, ArchiveFileRole> = { pdf: "article-pdf", jats: "article-jats", html: "article-html" };

/**
 * Everything the journal archive is made of, in one pass.
 *
 * Read-only. Takes the journal section's read gate — it is the catalogue, and
 * anyone who can see the Journal section can already see all of it on screen.
 * The audit line and the wider gate live on the export that hands over bytes.
 */
/** Article columns for the export: everything the table has minus `searchTsv`,
 *  which is a search index rather than archive content. Derived from the table
 *  so a column added tomorrow is exported without anyone remembering to. */
function articleColumnsForExport() {
  const { searchTsv: _searchIndexNotExported, ...columns } = getTableColumns(journalArticles);
  return columns;
}

export async function buildArchivePlan(actor: Actor): Promise<ArchivePlan> {
  assertSection(actor, "journal", "read");

  const [issueRows, sectionRows, articleRows, galleyRows, authorRows, citationRows] = await Promise.all([
    db.select().from(journalIssues).orderBy(asc(journalIssues.volume), asc(journalIssues.number)),
    db.select().from(journalSections),
    // Every column EXCEPT search_tsv. That one is ~12 KB a row of full-text
    // index, it belongs to nothing an archive consumer could use, and a bare
    // `select()` over 1,422 articles would drag 17 MB of it into this process
    // to be thrown away.
    db.select(articleColumnsForExport()).from(journalArticles),
    db.select().from(articleGalleys).orderBy(asc(articleGalleys.position)),
    db
      .select({
        articleId: articleAuthors.articleId,
        authorId: journalAuthors.id,
        position: articleAuthors.position,
        name: bylineName,
        affiliation: journalAuthors.affiliation,
        orcid: journalAuthors.orcid,
        orcidAuthenticated: journalAuthors.orcidAuthenticated,
        memberId: journalAuthors.memberId,
      })
      .from(articleAuthors)
      .innerJoin(journalAuthors, eq(journalAuthors.id, articleAuthors.authorId))
      .orderBy(asc(articleAuthors.position)),
    readReferences(db).then((rows) =>
      rows.map((r) => ({
        articleId: r.articleId,
        position: r.position,
        rawText: r.text,
        doi: r.doi,
        kind: r.kind,
        placed: r.placed,
        title: r.fields.find((f) => f.field === "title" && (f.ordinal ?? 0) === 0)?.value ?? "",
        container: r.fields.find((f) => f.field === "container" && (f.ordinal ?? 0) === 0)?.value ?? "",
        year: r.fields.find((f) => f.field === "year" && (f.ordinal ?? 0) === 0)?.value ?? "",
      })),
    ),
  ]);

  const sectionById = new Map(sectionRows.map((s) => [s.id, s]));
  const bylineByArticle = new Map<string, typeof authorRows>();
  for (const a of authorRows) {
    const list = bylineByArticle.get(a.articleId);
    if (list) list.push(a);
    else bylineByArticle.set(a.articleId, [a]);
  }
  const citationCount = new Map<string, number>();
  for (const cRow of citationRows) citationCount.set(cRow.articleId, (citationCount.get(cRow.articleId) ?? 0) + 1);

  const galleysByArticle = new Map<string, typeof galleyRows>();
  for (const g of galleyRows) {
    const list = galleysByArticle.get(g.articleId);
    if (list) list.push(g);
    else galleysByArticle.set(g.articleId, [g]);
  }

  const journalDir = journalDirName();
  const files: PlannedFile[] = [];
  const taken = new Set<string>();

  const articlesByIssue = new Map<string, typeof articleRows>();
  const orphans: typeof articleRows = [];
  for (const a of articleRows) {
    if (!a.issueId) {
      orphans.push(a);
      continue;
    }
    const list = articlesByIssue.get(a.issueId);
    if (list) list.push(a);
    else articlesByIssue.set(a.issueId, [a]);
  }

  /**
   * The table of contents order.
   *
   * 🛑 `journal_sections.position, journal_articles.toc_position,
   * journal_articles.created_at`, all three NULLS LAST, is exactly what
   * getIssueWithToc() in services/journal.ts uses to render the public TOC. The
   * archive's "01", "02", "03" have to agree with the website and with the
   * printed issue, so this sort is copied from there rather than invented; on
   * issue 37.2 it reproduces the printed order (Editorial, then the articles, Time of
   * Exercise …).
   *
   * The one addition is the first key: an unpublished article sorts to the END,
   * so a draft sitting in an issue cannot renumber the published articles around
   * it.
   */
  const NULLS_LAST = Number.MAX_SAFE_INTEGER;
  const tocOrder = (rows: typeof articleRows): typeof articleRows =>
    [...rows].sort((x, y) => {
      const draft = Number(x.publishedAt == null) - Number(y.publishedAt == null);
      if (draft) return draft;
      const px = x.sectionId ? (sectionById.get(x.sectionId)?.position ?? NULLS_LAST) : NULLS_LAST;
      const py = y.sectionId ? (sectionById.get(y.sectionId)?.position ?? NULLS_LAST) : NULLS_LAST;
      if (px !== py) return px - py;
      const tx = x.tocPosition ?? NULLS_LAST;
      const ty = y.tocPosition ?? NULLS_LAST;
      if (tx !== ty) return tx - ty;
      return x.createdAt.getTime() - y.createdAt.getTime();
    });

  const buildArticle = (a: (typeof articleRows)[number], issue: IssueIdentity | null, order: number, orderWidth: number): PlannedArticle => {
    const byline = bylineByArticle.get(a.id) ?? [];
    const identity: ArticleIdentity = {
      order,
      orderWidth,
      title: a.title,
      authors: byline.map((b) => b.name),
      slug: a.slug,
    };
    const paths: Record<ArticleFileKind, string> = { pdf: "", jats: "", html: "" };

    if (issue) {
      for (const g of galleysByArticle.get(a.id) ?? []) {
        const kind = g.format as ArticleFileKind;
        const role = GALLEY_ROLE[g.format];
        if (!role) continue;
        // uniquePath is belt and braces: the running order already makes a
        // collision impossible inside an issue. It is here because the failure
        // it prevents — one article silently overwriting another on the
        // filesystem — is the worst thing this archive could do quietly.
        const archivePath = uniquePath(articlePath("harbour", issue, identity, kind, { journalDir }), taken);
        // The pkp layout takes one JATS and one PDF per article and nothing
        // else; its importer wants EXACTLY one of each in the version folder.
        const pkpPath = kind === "html" ? "" : articlePath("pkp", issue, identity, kind);
        paths[kind] = archivePath;
        files.push({
          storageKey: g.fileKey,
          role,
          format: g.format,
          mime: g.mime,
          sizeBytes: g.sizeBytes,
          articleId: a.id,
          issueId: a.issueId!,
          title: a.title,
          archivePath,
          pkpPath,
        });
      }
    }

    return {
      id: a.id,
      identity,
      issueId: a.issueId,
      sectionTitle: a.sectionId ? (sectionById.get(a.sectionId)?.title ?? null) : null,
      subtitle: a.subtitle,
      abstract: a.abstract,
      doi: a.doi,
      doiStatus: a.doiStatus,
      access: a.access,
      license: a.license,
      publishedAt: a.publishedAt,
      firstPage: a.firstPage,
      lastPage: a.lastPage,
      keywords: a.keywords,
      reviewedWorkTitle: a.reviewedWorkTitle,
      reviewedWorkAuthors: a.reviewedWorkAuthors,
      reviewedWorkPublisher: a.reviewedWorkPublisher,
      reviewedWorkYear: a.reviewedWorkYear,
      reviewedWorkIsbn: a.reviewedWorkIsbn,
      citationCount: citationCount.get(a.id) ?? 0,
      paths,
    };
  };

  const issues: PlannedIssue[] = issueRows.map((i) => {
    const identity: IssueIdentity = {
      volume: i.volume,
      number: i.number,
      // 🛑 Derived. journal_issues has no year column — see KNOWN_GAPS. UTC, so
      // the folder name does not move with the server's timezone.
      year: i.publishedAt ? i.publishedAt.getUTCFullYear() : null,
      slug: i.slug,
    };
    const ordered = tocOrder(articlesByIssue.get(i.id) ?? []);
    const orderWidth = Math.max(2, String(ordered.length).length);
    const articles = ordered.map((a, idx) => buildArticle(a, identity, idx + 1, orderWidth));

    if (i.coverImageKey) {
      const ext = extOf(i.coverImageKey, "jpg");
      files.push({
        storageKey: i.coverImageKey,
        role: "issue-cover",
        format: "cover",
        mime: `image/${ext === "jpg" ? "jpeg" : ext}`,
        sizeBytes: null,
        articleId: null,
        issueId: i.id,
        title: `${harbourIssueDir(identity)} cover`,
        archivePath: uniquePath(issueFilePath("harbour", identity, "cover", ext, { journalDir }), taken),
        pkpPath: issueFilePath("pkp", identity, "cover", ext),
      });
    }
    if (i.pdfFileKey) {
      files.push({
        storageKey: i.pdfFileKey,
        role: "issue-pdf",
        format: "issue-pdf",
        mime: "application/pdf",
        sizeBytes: null,
        articleId: null,
        issueId: i.id,
        title: `${harbourIssueDir(identity)} (complete issue)`,
        archivePath: uniquePath(issueFilePath("harbour", identity, "issue-pdf", extOf(i.pdfFileKey, "pdf"), { journalDir }), taken),
        // 🛑 Empty on purpose: pkp/articleImporter's tree has no place for a
        // full-issue PDF. Emitting one somewhere plausible would produce an
        // import that either fails or quietly attaches it to the wrong thing.
        pkpPath: "",
      });
    }

    return {
      id: i.id,
      identity,
      title: i.title,
      editors: i.editors,
      doi: i.doi,
      doiStatus: i.doiStatus,
      publishedAt: i.publishedAt,
      coverImageKey: i.coverImageKey,
      pdfFileKey: i.pdfFileKey,
      articles,
    };
  });

  return {
    issues,
    orphanArticles: orphans.map((a, idx) => buildArticle(a, null, idx + 1, 2)),
    files,
    authors: authorRows,
    citations: citationRows,
    journalDir,
  };
}

/** The journal's identifiers, for the README and the Crossref file. */
export async function journalIdentity(): Promise<{ doiPrefix: string; issnOnline: string; issnPrint: string; societyName: string; contactEmail: string }> {
  const [s] = await db.select().from(appSettings).limit(1);
  return {
    doiPrefix: DOI_PREFIX,
    issnOnline: JOURNAL_ISSN_ONLINE,
    issnPrint: JOURNAL_ISSN_PRINT,
    societyName: s?.societyName ?? "",
    contactEmail: s?.contactEmail ?? "",
  };
}

/** Issue editors as structured rows, where they were linked to member records. */
export async function issueEditorRows(): Promise<{ issueId: string; name: string; position: number }[]> {
  return db
    .select({ issueId: journalIssueEditors.issueId, name: journalIssueEditors.name, position: journalIssueEditors.position })
    .from(journalIssueEditors)
    .orderBy(asc(journalIssueEditors.position));
}

// ─── The metadata zip ────────────────────────────────────────────────────────

export type JournalMetadata = { entries: ZipEntry[]; counts: Record<string, number> };

const header = (def: FileDef): string[] => def.columns.map((col) => col.column);
/** Trailing newline so `wc -l` agrees with the row count somebody was told to check. */
const csvFile = (def: FileDef, rows: string[][]): string => toCsv(header(def), rows) + "\n";
const fileDef = (path: string): FileDef => {
  const f = JOURNAL_EXPORT_FILES.find((x) => x.path === path);
  if (!f) throw new Error(`journal-export: no column definition for "${path}"`);
  return f;
};

/**
 * Everything about the journal that is not a galley file, as zip entries.
 *
 * 🛑 ENTRIES, NOT A ZIP, and that is the whole point of the shape. There is ONE
 * journal archive: the spreadsheets, the Crossref file, the README and the
 * 4,400 PDFs and XML files all live in a single download, because two
 * half-exports mean two buttons and two mental models. This returns the small
 * half so services/journal-archive-build.ts can write it into the same file as
 * the big half.
 *
 * Read-only and un-audited: the audit line belongs to the act of taking the
 * archive, which is recorded once when a build is requested.
 */
export async function journalMetadataEntries(actor: Actor, now: Date = new Date()): Promise<JournalMetadata> {
  assertSuperadmin(actor);

  const base = baseUrl();
  const plan = await buildArchivePlan(actor);
  const identity = await journalIdentity();

  const allArticles = [...plan.issues.flatMap((i) => i.articles), ...plan.orphanArticles];
  const issueById = new Map(plan.issues.map((i) => [i.id, i]));

  // ─── issues.csv ────────────────────────────────────────────────────────────
  const issueRows: string[][] = plan.issues.map((i) => [
    i.id,
    i.identity.volume == null ? "" : String(i.identity.volume),
    i.identity.number == null ? "" : String(i.identity.number),
    i.identity.year == null ? "" : String(i.identity.year),
    plain(i.title),
    oneLine(i.editors),
    plain(i.doi),
    plain(i.doiStatus),
    isoDate(i.publishedAt),
    i.identity.slug,
    issueUrl(base, i.identity.slug),
    String(i.articles.length),
    plain(i.coverImageKey),
    plain(i.pdfFileKey),
    harbourIssueDir(i.identity),
  ]);

  // ─── articles.csv ──────────────────────────────────────────────────────────
  const bylineByArticle = new Map<string, string[]>();
  for (const a of plan.authors) {
    const list = bylineByArticle.get(a.articleId);
    if (list) list.push(a.name);
    else bylineByArticle.set(a.articleId, [a.name]);
  }

  const articleRows: string[][] = allArticles.map((a) => {
    const issue = a.issueId ? issueById.get(a.issueId) : undefined;
    return [
      a.id,
      a.issueId ?? "",
      issue?.identity.volume == null ? "" : String(issue.identity.volume),
      issue?.identity.number == null ? "" : String(issue.identity.number),
      issue?.identity.year == null ? "" : String(issue.identity.year),
      plain(a.sectionTitle),
      String(a.identity.order),
      // Full title, unflattened — the archive filename is the lossy copy, this
      // is the real one. Newlines collapsed only.
      oneLine(a.identity.title),
      oneLine(a.subtitle),
      // Semicolons: an author list is not the same kind of multi-value as a set
      // of tags, and "Smith, J; Jones, A" is how every citation style writes it.
      (bylineByArticle.get(a.id) ?? []).join("; "),
      oneLine(a.abstract),
      // Semicolons for the same reason as the byline: a keyword can contain a
      // comma, and none in the corpus contains a semicolon.
      (a.keywords ?? []).map((k) => oneLine(k)).join("; "),
      plain(a.doi),
      plain(a.doiStatus),
      a.identity.slug,
      articleUrl(base, a.identity.slug),
      plain(a.access),
      isoDate(a.publishedAt),
      a.firstPage == null ? "" : String(a.firstPage),
      a.lastPage == null ? "" : String(a.lastPage),
      plain(a.license),
      oneLine(a.reviewedWorkTitle),
      oneLine(a.reviewedWorkAuthors),
      oneLine(a.reviewedWorkPublisher),
      a.reviewedWorkYear == null ? "" : String(a.reviewedWorkYear),
      plain(a.reviewedWorkIsbn),
      String(a.citationCount),
      a.paths.pdf,
      a.paths.jats,
      a.paths.html,
    ];
  });

  // ─── authors.csv — one row per author PER ARTICLE ─────────────────────────
  const authorRows: string[][] = plan.authors.map((a) => [
    a.articleId,
    a.authorId,
    String(a.position + 1),
    plain(a.name),
    oneLine(a.affiliation),
    plain(normaliseOrcid(a.orcid) ?? a.orcid),
    yesNo(a.orcidAuthenticated),
    a.memberId ?? "",
  ]);

  // ─── citations.csv ─────────────────────────────────────────────────────────
  const doiByArticle = new Map(allArticles.map((a) => [a.id, a.doi ?? ""]));
  const citationRows: string[][] = plan.citations.map((cRow) => [
    cRow.articleId,
    doiByArticle.get(cRow.articleId) ?? "",
    String(cRow.position + 1),
    oneLine(cRow.rawText),
    plain(cRow.doi),
    cRow.kind ?? "",
    oneLine(cRow.title),
    oneLine(cRow.container),
    cRow.year,
    yesNo(cRow.placed),
  ]);

  // ─── file-manifest.csv ─────────────────────────────────────────────────────
  const manifestRows: string[][] = plan.files.map((f) => [
    f.storageKey,
    f.archivePath,
    f.pkpPath,
    f.role,
    f.format,
    f.mime,
    f.sizeBytes == null ? "" : String(f.sizeBytes),
    f.articleId ?? "",
    f.issueId,
    oneLine(f.title),
  ]);

  const sheets: { def: FileDef; rows: string[][] }[] = [
    { def: fileDef("issues.csv"), rows: issueRows },
    { def: fileDef("articles.csv"), rows: articleRows },
    { def: fileDef("authors.csv"), rows: authorRows },
    { def: fileDef("citations.csv"), rows: citationRows },
    { def: fileDef("file-manifest.csv"), rows: manifestRows },
  ];

  const counts: Record<string, number> = {};
  const entries: ZipEntry[] = [];
  for (const s of sheets) {
    counts[s.def.path] = s.rows.length;
    entries.push({ path: s.def.path, data: csvFile(s.def, s.rows) });
  }

  // ─── The Crossref bulk URL update ──────────────────────────────────────────
  // Already-built machinery (lib/crossref-urls.ts), included here because the
  // moment somebody takes this export is exactly the moment the DOIs need
  // repointing — and after a Crossref membership lapses it can never be done.
  // Built against the CURRENT base URL: correct for a same-content host move,
  // wrong for a move off Harbour, so the README says to regenerate it with
  // --base-url. The file is inert either way; nothing here contacts Crossref.
  const crossref = await crossrefUrlRows(actor, base);
  const crossrefFiles: string[] = [];
  let crossrefUrlCount = 0;
  for (const [prefix, rows] of groupByPrefix([...crossref.articles, ...crossref.issues])) {
    const parts = splitCrossrefUrlFiles(identity.contactEmail || ORG_CONTACT_EMAIL, prefix, rows);
    crossrefUrlCount += rows.length;
    for (const [idx, body] of parts.entries()) {
      // .txt, not .tsv — Crossref's documented requirement.
      const name = parts.length > 1 ? `crossref-url-update-${prefix}-${idx + 1}.txt` : `crossref-url-update-${prefix}.txt`;
      entries.push({ path: name, data: body });
      crossrefFiles.push(name);
    }
  }

  // ─── reference/ ────────────────────────────────────────────────────────────
  const included = sheets.map((s) => s.def);
  entries.push({ path: "reference/data-dictionary.csv", data: toCsv(DATA_DICTIONARY_HEADER, dataDictionaryRows(included)) + "\n" });
  entries.push({
    path: "reference/counts.csv",
    data: toCsv(["File", "Rows"], Object.entries(counts).map(([f, c]) => [f, String(c)])) + "\n",
  });

  // Lossless, per table. NDJSON rather than one array so a reader can stream it
  // and a truncated file still parses up to the break.
  const ndjson = {
    journal_issues: plan.issues.map((i) => ({
      id: i.id,
      volume: i.identity.volume,
      number: i.identity.number,
      title: i.title,
      editors: i.editors,
      slug: i.identity.slug,
      doi: i.doi,
      doi_status: i.doiStatus,
      published_at: i.publishedAt,
      cover_image_key: i.coverImageKey,
      pdf_file_key: i.pdfFileKey,
    })),
    journal_articles: allArticles.map((a) => ({
      id: a.id,
      issue_id: a.issueId,
      section: a.sectionTitle,
      running_order: a.identity.order,
      title: a.identity.title,
      subtitle: a.subtitle,
      abstract: a.abstract,
      slug: a.identity.slug,
      doi: a.doi,
      doi_status: a.doiStatus,
      access: a.access,
      license: a.license,
      published_at: a.publishedAt,
      first_page: a.firstPage,
      last_page: a.lastPage,
      keywords: a.keywords,
      reviewed_work_title: a.reviewedWorkTitle,
      reviewed_work_authors: a.reviewedWorkAuthors,
      reviewed_work_publisher: a.reviewedWorkPublisher,
      reviewed_work_year: a.reviewedWorkYear,
      reviewed_work_isbn: a.reviewedWorkIsbn,
    })),
    article_authors: plan.authors,
    citations: plan.citations,
    article_galleys: plan.files,
  };
  for (const [name, rows] of Object.entries(ndjson)) {
    entries.push({ path: `reference/tables/${name}.ndjson`, data: rows.map((r) => JSON.stringify(r)).join("\n") + "\n" });
  }

  // ─── README ────────────────────────────────────────────────────────────────
  const published = plan.issues.map((i) => i.publishedAt).filter((d): d is Date => d != null).sort((a, b) => a.getTime() - b.getTime());
  entries.push({
    path: "README.md",
    data: buildJournalReadme({
      now,
      base,
      counts,
      files: included,
      issues: plan.issues.length,
      articles: allArticles.length,
      openAccess: allArticles.filter((a) => a.access === "open").length,
      fileBytes: plan.files.reduce((sum, f) => sum + (f.sizeBytes ?? 0), 0),
      fileCount: plan.files.length,
      earliest: published.length ? isoDate(published[0]!).slice(0, 4) : "—",
      latest: published.length ? isoDate(published[published.length - 1]!).slice(0, 4) : "—",
      doiPrefix: identity.doiPrefix,
      issnOnline: identity.issnOnline,
      crossrefFiles,
      crossrefUrlCount,
      journalDir: plan.journalDir,
    }),
  });

  return { entries, counts };
}
