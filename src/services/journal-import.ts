import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { and, eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { articleGalleys, journalArticles, journalAuthors, journalIssues, journalSections } from "../db/schema/index.js";
import { replaceByline } from "./article-byline.js";
import { sanitizeArticleHtml, sanitizeArticleHtmlBytes } from "../lib/html-sanitize.js";
import { parseJats, usableKeywords, usablePages, type JatsArticle, type JatsAuthor } from "../lib/jats.js";
import { parseArchivePath, pipelineFileKind, type ArticleFileKind } from "../lib/journal-archive.js";
import { liveAuthorKey } from "../lib/journal-authors.js";
import { normaliseOrcid } from "../lib/orcid.js";
import { JOURNAL_TITLE } from "../lib/org.js";
import { slugify } from "../lib/slug.js";
import { recordAudit } from "./audit.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { getSettings } from "./settings.js";
import { resolveAuthorKey } from "./journal-authors.js";
import { linkAuthorsToMembers } from "./journal.js";
import { replaceArticleCitations } from "./journal-citation-fields.js";
import { putObject } from "./storage.js";

// ─────────────────────────────────────────────────────────────────────────────
// PUBLISHING A NEW ISSUE, WITHOUT OJS.
//
// Reads what the publishing pipeline emits — a folder per issue,
// `NN-slug.jats.xml` + `NN-slug.pdf` + `NN-slug.galley.html` + `toc.json` — using
// the `pipeline` layout in lib/journal-archive.ts, the same module the export
// writes its tree with. One vocabulary, read in both directions.
//
// What is deliberately NOT here:
//   · No OJS anything. No native XML, no submission ids, no pipe8 restore.
//   · No DOI minting — services/doi.ts does that, and it should happen after a
//     human has looked at the imported issue, not during an import.
//   · No content generation. The PDF-to-HTML-to-JATS pipeline stays where it is.
//
// Relationship to scripts/migrate/import-ojs-write.ts: that is the one-time
// backfill's commit path, keyed on `ojs:sub:<id>`. This is the ongoing one.
// They deliberately do not share code: the backfill is frozen and proven over
// 1,422 articles, and refactoring it to serve a second caller would put the
// whole migration at risk to save a hundred lines.
// ─────────────────────────────────────────────────────────────────────────────

/** Files the pipeline writes that are working state, not publishable content. */
const IGNORED_FILES = /^(toc|doi_matches|.*\.raw|.*\.post)\.(json|html)$|^\./i;

export type PlannedImportArticle = {
  /** 1-based running order, from the `NN-` filename prefix. */
  order: number;
  /** Slug from the filename; re-derived from the title if the filename has none. */
  slug: string;
  jats: JatsArticle;
  /** Absolute paths of the renditions found on disk. */
  files: Partial<Record<ArticleFileKind, string>>;
  /** From toc.json — the JATS does not carry it. */
  section: string | null;
  /** toc.json's title, kept only to cross-check the JATS. */
  tocTitle: string | null;
  warnings: string[];
};

export type IssueImportPlan = {
  dir: string;
  volume: number | null;
  number: number | null;
  publishedAt: Date | null;
  articles: PlannedImportArticle[];
  coverPath: string | null;
  issuePdfPath: string | null;
  warnings: string[];
};

/** Shape of the pipeline's toc.json, as far as this cares. */
type TocFile = {
  volume?: number;
  issue?: number;
  date?: string;
  articles?: { title?: string; authors?: string; section?: string; journal_page_start?: number; journal_page_end?: number; keywords?: string[] }[];
};

/**
 * "July 2026" → a Date, because that is the format toc.json uses.
 *
 * 🛑 Parsed to UTC MIDNIGHT ON THE FIRST, deliberately. `new Date("July 2026")`
 * is parsed in the server's LOCAL timezone, so an issue published in July shows
 * as 30 June in a UTC-negative deployment — and the archive folder name is built
 * from the year, so it would silently misfile the issue.
 */
export function parseTocDate(raw: string | undefined): Date | null {
  if (!raw) return null;
  const iso = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(raw.trim());
  if (iso) return new Date(Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3] ?? "1")));
  const monthYear = /^([A-Za-z]+)\s+(\d{4})$/.exec(raw.trim());
  if (monthYear) {
    const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
    const idx = months.indexOf(monthYear[1]!.toLowerCase());
    if (idx >= 0) return new Date(Date.UTC(Number(monthYear[2]), idx, 1));
  }
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Access rule, derived from the real corpus rather than invented: editorials
 * and book reviews are open and research articles are paywalled — the
 * Society's actual practice, applied by default and overridable per article
 * in the editor afterwards.
 */
export function accessForSection(section: string | null, fallback: "open" | "paywall"): "open" | "paywall" {
  if (!section) return fallback;
  return /editorial|review/i.test(section) ? "open" : fallback;
}

/**
 * Read an issue folder into a plan, WITHOUT touching the database.
 *
 * Separated from the write so a dry run needs no DB and so the admin upload can
 * show somebody what was found before anything is committed. Every problem is
 * collected as a warning rather than thrown: an issue with one unreadable
 * article should import the other twenty and say so.
 */
export async function readIssueFolder(dir: string): Promise<IssueImportPlan> {
  const warnings: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });

  let toc: TocFile = {};
  if (entries.some((e) => e.isFile() && e.name === "toc.json")) {
    try {
      toc = JSON.parse(await readFile(join(dir, "toc.json"), "utf8")) as TocFile;
    } catch (e) {
      warnings.push(`toc.json could not be read (${e instanceof Error ? e.message : "unknown"}); sections and the issue date are unavailable.`);
    }
  } else {
    warnings.push("No toc.json — sections, the issue date and the running-order cross-check are unavailable. Article order comes from the filename prefixes.");
  }

  // Group the renditions by running order. The order is in the filename, which
  // is the pipeline's shape — see the `pipeline` layout in lib/journal-archive.ts.
  const byOrder = new Map<number, { slug: string; files: Partial<Record<ArticleFileKind, string>> }>();
  let cover: string | null = null;
  let issuePdf: string | null = null;

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (IGNORED_FILES.test(name)) continue;
    if (/^cover\.(jpe?g|png|tiff?|webp)$/i.test(name)) {
      cover = join(dir, name);
      continue;
    }
    if (/^issue\.pdf$/i.test(name)) {
      issuePdf = join(dir, name);
      continue;
    }
    const kind = pipelineFileKind(name);
    if (!kind) continue;
    // The directory name may or may not be "<volume>.<number>", so the parse is
    // done on a synthetic path: only the filename half is relied on here.
    const parsed = parseArchivePath("pipeline", `0.0/${name}`);
    if (!parsed || parsed.order == null) {
      warnings.push(`Skipped "${name}" — the filename has no NN- running-order prefix.`);
      continue;
    }
    const slug = parsed.slugHint ?? "";
    const held = byOrder.get(parsed.order);
    if (held) held.files[kind] = join(dir, name);
    else byOrder.set(parsed.order, { slug, files: { [kind]: join(dir, name) } });
  }

  const articles: PlannedImportArticle[] = [];

  for (const order of [...byOrder.keys()].sort((a, b) => a - b)) {
    const found = byOrder.get(order)!;
    const perArticle: string[] = [];
    const jatsPath = found.files.jats;
    if (!jatsPath) {
      warnings.push(`Article ${order} ("${found.slug}") has no JATS file — skipped. The XML is the metadata; a PDF alone carries none.`);
      continue;
    }
    let jats: JatsArticle;
    try {
      jats = parseJats(await readFile(jatsPath, "utf8"));
    } catch (e) {
      warnings.push(`Article ${order}: ${basename(jatsPath)} could not be parsed (${e instanceof Error ? e.message : "unknown"}) — skipped.`);
      continue;
    }
    if (!jats.title) {
      warnings.push(`Article ${order}: the JATS has no <article-title> — skipped, because an untitled article is not publishable.`);
      continue;
    }
    if (!found.files.pdf) perArticle.push("no PDF galley");
    if (!jats.authors.length) perArticle.push("no authors in the JATS");

    const tocEntry = toc.articles?.[order - 1];
    // 🛑 Cross-check, don't trust. The files and toc.json are matched by
    // POSITION, so a toc.json from a different run of the pipeline would attach
    // every article to the wrong section without anything looking wrong.
    if (tocEntry?.title && jats.title && tocEntry.title.trim() !== jats.title.trim()) {
      perArticle.push(`toc.json calls this "${tocEntry.title}" but the JATS says "${jats.title}" — the folder may hold files from two different runs`);
    }
    articles.push({
      order,
      slug: found.slug || slugify(jats.title, `article-${order}`),
      jats,
      files: found.files,
      section: tocEntry?.section ?? null,
      tocTitle: tocEntry?.title ?? null,
      warnings: perArticle,
    });
  }

  // Volume and number: toc.json first, then whatever the JATS agrees on, then
  // the directory name. Three sources, and a disagreement is worth saying.
  const jatsVolumes = new Set(articles.map((a) => a.jats.volume).filter((v): v is number => v != null));
  const jatsIssues = new Set(articles.map((a) => a.jats.issue).filter((v): v is number => v != null));
  const dirMatch = /^(\d+)\.(\d+)$/.exec(basename(dir));
  const volume = toc.volume ?? (jatsVolumes.size === 1 ? [...jatsVolumes][0]! : null) ?? (dirMatch ? Number(dirMatch[1]) : null);
  const number = toc.issue ?? (jatsIssues.size === 1 ? [...jatsIssues][0]! : null) ?? (dirMatch ? Number(dirMatch[2]) : null);
  if (jatsVolumes.size > 1) warnings.push(`The JATS files disagree about the volume (${[...jatsVolumes].join(", ")}).`);
  if (jatsIssues.size > 1) warnings.push(`The JATS files disagree about the issue number (${[...jatsIssues].join(", ")}).`);

  // Publication date: toc.json's "July 2026", else the JATS pub-dates.
  const jatsDates = [...new Set(articles.map((a) => a.jats.publishedAt).filter((d): d is string => Boolean(d)))].sort();
  const publishedAt = parseTocDate(toc.date) ?? (jatsDates[0] ? new Date(`${jatsDates[0]}T00:00:00Z`) : null);
  if (jatsDates.length > 1) warnings.push(`The JATS files carry ${jatsDates.length} different publication dates; using the earliest (${jatsDates[0]}).`);

  if (!articles.length) warnings.push("No importable articles found in this folder.");

  return {
    dir,
    volume,
    number,
    publishedAt,
    articles,
    coverPath: cover,
    issuePdfPath: issuePdf,
    warnings,
  };
}

export type ImportResult = {
  issueId: string;
  issueSlug: string;
  created: boolean;
  articlesWritten: number;
  galleysWritten: number;
  citationsWritten: number;
  authorsLinked: number;
  warnings: string[];
};

const GALLEY_MIME: Record<ArticleFileKind, string> = { pdf: "application/pdf", jats: "text/xml", html: "text/html" };
const COVER_MIME: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", tif: "image/tiff", tiff: "image/tiff", webp: "image/webp" };

/** Dedup key for an author, matching the OJS import's normalised-name approach.
 *  Canonical in lib/journal-authors.ts, which the author admin recomputes a
 *  rename with — the key and the thing that re-derives it cannot be two
 *  implementations. Re-exported here because this is where callers look. */
export const authorKey = liveAuthorKey;

/**
 * Find or create the author rows for a set of JATS bylines, keyed by `authorKey`.
 *
 * 🛑 ONE IMPLEMENTATION, DELIBERATELY. The issue import and adding a single
 * article from its PDF derive the same author facts from the same JATS, and
 * one place decides when it is safe to overwrite an ORCID.
 *
 * Deduplicates within the call, so an author appearing in six articles of an
 * issue is looked up once.
 */
export async function upsertJatsAuthors(authors: JatsAuthor[]): Promise<Map<string, string>> {
  const authorIdByKey = new Map<string, string>();
  for (const a of authors) {
    const key = authorKey(a.name);
    if (authorIdByKey.has(key)) continue;
    // 🛑 THROUGH `resolveAuthorKey`, NOT A BARE LOOKUP ON `source_ref`. An
    // author renamed or merged in the admin left their old key behind as an
    // alias; a byline still carrying the old spelling upstream has to land on
    // the row that absorbed it, or the import re-creates the merged-away
    // author (services/journal-authors.ts).
    const existingId = await resolveAuthorKey(key);
    if (existingId) {
      const existing = { id: existingId };
      // 🛑 Only fill in what is missing. An ORCID iD the author VERIFIED
      // themselves must never be overwritten by one asserted in a JATS file —
      // that would silently downgrade a verified claim to an editorial one.
      const [current] = await db.select().from(journalAuthors).where(eq(journalAuthors.id, existing.id)).limit(1);
      const patch: Record<string, unknown> = {};
      if (!current?.affiliation && a.affiliation) patch.affiliation = a.affiliation;
      // Whatever form the byline gave it in, stored in the one form every reader
      // takes (lib/orcid.ts); one that is not an iD is not stored.
      const orcid = normaliseOrcid(a.orcid);
      if (!current?.orcid && orcid && !current?.orcidAuthenticated) patch.orcid = orcid;
      if (Object.keys(patch).length) await db.update(journalAuthors).set(patch).where(eq(journalAuthors.id, existing.id));
      authorIdByKey.set(key, existing.id);
    } else {
      const [row] = await db
        .insert(journalAuthors)
        // orcidAuthenticated stays false: an iD in a JATS file is an assertion
        // about the author, not by them.
        .values({ sourceRef: key, name: a.name, affiliation: a.affiliation, orcid: normaliseOrcid(a.orcid) })
        .returning({ id: journalAuthors.id });
      authorIdByKey.set(key, row!.id);
    }
  }
  return authorIdByKey;
}

/**
 * Write a read plan into Harbour.
 *
 * Idempotent on `source_ref` (`pipeline:<vol>.<no>:<NN>`), so a re-run after a
 * correction updates in place rather than duplicating.
 *
 * 🛑 THE COLLISION GUARD IS THE IMPORTANT PART. The existing 1,422 articles came
 * from OJS and are keyed `ojs:sub:<id>`; this importer cannot know those ids. So
 * importing an issue that is ALREADY in Harbour would not match anything and
 * would cheerfully create a second copy of every article in it — with new slugs,
 * new DOIs pending, and the old ones still live. It refuses instead, unless the
 * caller says explicitly that it means to take the issue over.
 */
export async function importIssue(
  actor: Actor,
  plan: IssueImportPlan,
  opts: { editors?: string | null; adopt?: boolean; defaultAccess?: "open" | "paywall" } = {},
): Promise<ImportResult> {
  assertSection(actor, "journal", "write");

  if (!plan.articles.length) throw new ServiceError("invalid", "That folder has no importable articles.");
  if (plan.volume == null || plan.number == null) {
    throw new ServiceError("invalid", "Could not determine the volume and issue number — set them in toc.json, name the folder <volume>.<number>, or check the JATS.");
  }

  const warnings = [...plan.warnings];
  const settings = await getSettings(actor);
  const fallbackAccess = opts.defaultAccess ?? (settings.journal.defaultAccess === "open" ? "open" : "paywall");
  const sourceRef = `pipeline:${plan.volume}.${plan.number}`;
  const slug = `vol-${plan.volume}-no-${plan.number}`;

  // Does this issue already exist, and did WE put it there?
  const [existingBySource] = await db.select().from(journalIssues).where(eq(journalIssues.sourceRef, sourceRef)).limit(1);
  const [existingByNumber] = existingBySource
    ? [existingBySource]
    : await db
        .select()
        .from(journalIssues)
        .where(and(eq(journalIssues.volume, plan.volume), eq(journalIssues.number, plan.number)))
        .limit(1);

  if (existingByNumber && existingByNumber.sourceRef !== sourceRef && !opts.adopt) {
    throw new ServiceError(
      "invalid",
      `Volume ${plan.volume} number ${plan.number} is already in Harbour, imported from ${existingByNumber.sourceRef ?? "an unknown source"}. ` +
        `Importing it again would create a second copy of every article. Re-run with adopt to replace that issue's articles from this folder.`,
    );
  }

  // ── Issue ──────────────────────────────────────────────────────────────────
  const issueValues = {
    sourceRef,
    volume: plan.volume,
    number: plan.number,
    publishedAt: plan.publishedAt,
    ...(opts.editors !== undefined && opts.editors !== null ? { editors: opts.editors } : {}),
  };
  let issueId: string;
  let created = false;
  if (existingByNumber) {
    await db.update(journalIssues).set(issueValues).where(eq(journalIssues.id, existingByNumber.id));
    issueId = existingByNumber.id;
  } else {
    const [row] = await db
      .insert(journalIssues)
      // The issue title is the journal's own name on every issue in this corpus;
      // a special number can be renamed in the editor afterwards.
      .values({ ...issueValues, slug, title: JOURNAL_TITLE })
      .returning({ id: journalIssues.id });
    issueId = row!.id;
    created = true;
  }

  // ── Sections ───────────────────────────────────────────────────────────────
  // Matched by TITLE against what already exists, so an import does not create a
  // second "Book Reviews" beside the one holding 431 articles.
  const existingSections = await db.select().from(journalSections);
  const sectionIdByTitle = new Map(existingSections.map((s) => [s.title.trim().toLowerCase(), s.id]));
  let nextPosition = existingSections.reduce((max, s) => Math.max(max, s.position), -1) + 1;
  for (const title of new Set(plan.articles.map((a) => a.section).filter((s): s is string => Boolean(s)))) {
    if (sectionIdByTitle.has(title.trim().toLowerCase())) continue;
    const [row] = await db
      .insert(journalSections)
      .values({ sourceRef: `pipeline:section:${slugify(title, "section")}`, title, position: nextPosition++ })
      .returning({ id: journalSections.id });
    sectionIdByTitle.set(title.trim().toLowerCase(), row!.id);
    warnings.push(`Created a new section "${title}" — check it is not a variant spelling of an existing one.`);
  }

  // ── Authors ────────────────────────────────────────────────────────────────
  const authorIdByKey = await upsertJatsAuthors(plan.articles.flatMap((a) => a.jats.authors));

  // ── Articles ───────────────────────────────────────────────────────────────
  let articlesWritten = 0;
  let galleysWritten = 0;
  let citationsWritten = 0;

  for (const article of plan.articles) {
    const articleRef = `${sourceRef}:${String(article.order).padStart(2, "0")}`;
    const section = article.section ? (sectionIdByTitle.get(article.section.trim().toLowerCase()) ?? null) : null;
    const base = {
      sourceRef: articleRef,
      issueId,
      sectionId: section,
      title: article.jats.title,
      subtitle: article.jats.subtitle,
      abstract: article.jats.abstract,
      // 🛑 A DOI found in the JATS is recorded but NOT marked registered. The
      // pipeline mints DOIs that OJS then deposited; nothing here has deposited
      // anything, and claiming `registered` would exclude it from the Crossref
      // bulk URL update that repoints the corpus. services/doi.ts deposits.
      doi: article.jats.doi,
      doiStatus: article.jats.doi ? ("assigned" as const) : null,
      publishedAt: article.jats.publishedAt ? new Date(`${article.jats.publishedAt}T00:00:00Z`) : plan.publishedAt,
      // 🛑 Vetted, not copied. Ten of the 1,422 back-catalogue JATS files assert
      // an impossible range (page 0, or a last page before the first) from the
      // page-offset mapping on scanned issues. A null is a gap somebody can
      // fill; a wrong page number deposited to Crossref is a published error.
      ...usablePages(article.jats.firstPage, article.jats.lastPage),
      keywords: usableKeywords(article.jats.keywords),
    };

    // 🛑 SET ON FIRST IMPORT ONLY, deliberately absent from `base` above.
    // `access` is a DEFAULT derived from the section, not a fact read out of the
    // files — see accessForSection — and the office may have overridden it in
    // the editor since. Re-running an import is the ordinary way to correct a
    // galley, so applying the rule on the update branch would revert that
    // decision with nothing on screen to say so, and the direction that
    // matters is a leak: a piece deliberately paywalled in a section matching
    // /editorial|review/ would go back to open.
    const access = accessForSection(article.section, fallbackAccess);

    const [existing] = await db.select({ id: journalArticles.id }).from(journalArticles).where(eq(journalArticles.sourceRef, articleRef)).limit(1);
    let articleId: string;
    if (existing) {
      // Slug is identity once minted — never reset on a re-run, or a published
      // URL breaks and the unique index rejects the write.
      await db.update(journalArticles).set(base).where(eq(journalArticles.id, existing.id));
      articleId = existing.id;
    } else {
      try {
        const [row] = await db.insert(journalArticles).values({ ...base, slug: article.slug, access }).returning({ id: journalArticles.id });
        articleId = row!.id;
      } catch {
        const [row] = await db
          .insert(journalArticles)
          .values({ ...base, slug: `${article.slug}-${plan.volume}-${plan.number}-${article.order}`, access })
          .returning({ id: journalArticles.id });
        articleId = row!.id;
      }
    }
    articlesWritten++;

    // A printed name already on a byline that stays is kept.
    await replaceByline(db, articleId, article.jats.authors.flatMap((a) => authorIdByKey.get(authorKey(a.name)) ?? []));

    await replaceArticleCitations(db, articleId, article.jats.references);
    citationsWritten += article.jats.references.length;

    await db.delete(articleGalleys).where(eq(articleGalleys.articleId, articleId));
    let htmlBody: string | null = null;
    for (const kind of ["pdf", "jats", "html"] as const) {
      const path = article.files[kind];
      if (!path) continue;
      const key = `journal/${articleId}/${kind}.${kind === "jats" ? "xml" : kind}`;
      try {
        // 🛑 THE HTML RENDITION IS STORED SANITISED, NOT AS THE PIPELINE WROTE
        // IT. `api/journal/galley/[id]` serves an html galley inline as
        // `text/html` from Harbour's own origin, so the file must be as clean as
        // the body below. Same rule as `overrideHtmlGalley`; pdf and jats are
        // binary renditions and are stored untouched.
        const file = new Uint8Array(await readFile(path));
        const bytes = kind === "html" ? sanitizeArticleHtmlBytes(file) : file;
        if (await putObject(key, bytes, GALLEY_MIME[kind])) {
          // provenance: everything the publishing pipeline writes is derived
          // from the issue PDF. Named rather than left to the column default,
          // so a future reader of this loop is told which it is.
          await db.insert(articleGalleys).values({ articleId, format: kind, fileKey: key, mime: GALLEY_MIME[kind], label: kind.toUpperCase(), sizeBytes: bytes.length, provenance: "generated", provenanceAt: new Date() });
          galleysWritten++;
          if (kind === "html") htmlBody = new TextDecoder().decode(bytes);
        }
      } catch (e) {
        warnings.push(`Article ${article.order}: could not store the ${kind} file (${e instanceof Error ? e.message : "unknown"}).`);
      }
    }
    if (htmlBody) {
      // The HTML galley is also the inline full text the reader renders, and the
      // column is output with set:html — so it is allowlist-sanitised on the way
      // in, exactly as the OJS import does it.
      //
      // Applied again over bytes the loop above has already cleaned, and
      // deliberately: the sanitiser is idempotent, so the second pass costs
      // nothing and this line stays true on its own. The rendition and the body
      // are byte-for-byte the same document.
      await db.update(journalArticles).set({ bodyHtml: sanitizeArticleHtml(htmlBody) }).where(eq(journalArticles.id, articleId));
    }
  }

  // ── Issue-level files ──────────────────────────────────────────────────────
  if (plan.coverPath) {
    const ext = (plan.coverPath.split(".").pop() ?? "jpg").toLowerCase();
    const key = `journal/issues/${issueId}/cover.${ext}`;
    try {
      const bytes = new Uint8Array(await readFile(plan.coverPath));
      if (await putObject(key, bytes, COVER_MIME[ext] ?? "application/octet-stream")) {
        await db.update(journalIssues).set({ coverImageKey: key }).where(eq(journalIssues.id, issueId));
      }
    } catch {
      warnings.push("The cover image could not be stored.");
    }
  }
  if (plan.issuePdfPath) {
    const key = `journal/issues/${issueId}/issue.pdf`;
    try {
      const bytes = new Uint8Array(await readFile(plan.issuePdfPath));
      if (await putObject(key, bytes, "application/pdf")) {
        await db.update(journalIssues).set({ pdfFileKey: key }).where(eq(journalIssues.id, issueId));
      }
    } catch {
      warnings.push("The full-issue PDF could not be stored.");
    }
  } else {
    warnings.push("No issue.pdf in the folder — the issue has no full-issue download. The pipeline builds it separately.");
  }

  const noPages = plan.articles.filter((a) => usablePages(a.jats.firstPage, a.jats.lastPage).firstPage == null).length;
  if (noPages) warnings.push(`${noPages} article(s) have no usable page range in their JATS (missing, page 0, or a last page before the first) and were stored without one.`);

  const linked = await linkAuthorsToMembers();

  await recordAudit({
    actor,
    action: "journal.issue_imported",
    subjectLabel: `Vol. ${plan.volume} No. ${plan.number}`,
    detail: { articles: articlesWritten, galleys: galleysWritten, citations: citationsWritten, created, adopted: Boolean(existingByNumber && !existingBySource) },
  });

  return {
    issueId,
    issueSlug: existingByNumber?.slug ?? slug,
    created,
    articlesWritten,
    galleysWritten,
    citationsWritten,
    authorsLinked: linked.linked,
    warnings,
  };
}
