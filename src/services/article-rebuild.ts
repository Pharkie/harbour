import { createHash } from "node:crypto";
import { basename, join } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";

import { and, asc, countDistinct, desc, eq, inArray } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";

import { db } from "../db/client.js";
import { articleAuthors, articleGalleys, citations, journalArticles, journalAuthors, journalIssueBuilds, journalIssues, journalSections } from "../db/schema/index.js";
import { replaceArticleCitations } from "./journal-citation-fields.js";
import { bylineName, replaceByline } from "./article-byline.js";
import { checkArticlePdf, refusals, type PdfCheck } from "../lib/article-pdf-checks.js";
import { sanitizeArticleHtml, sanitizeArticleHtmlBytes } from "../lib/html-sanitize.js";
import { parseJats, usablePages, type JatsArticle } from "../lib/jats.js";
import { orcidError } from "../lib/orcid.js";
import { slugify } from "../lib/slug.js";
import { livePdfHash, overArticlePdf, supersedeArticle } from "./article-revisions.js";
import { withUniqueRetry } from "./db-retry.js";
import { authorKey, upsertJatsAuthors } from "./journal-import.js";
import { createArticle, deleteArticle, journalSlugTaken, uniqueSlug } from "./journal.js";
import { getObject } from "./storage.js";
import { listGalleys, uploadGalley } from "./galleys.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { ACTIVE_STATUSES, discardIssueBuild, markBuilding, startIssueBuild, type IssueBuild } from "./journal-issue-build.js";
import { buildWorkDir, isPipelineConfigured, prepareBuild, startStage, writeToc } from "./pipeline-client.js";

/**
 * Rebuilding ONE article from a corrected PDF.
 *
 * The pipeline is toc.json-driven, so a toc with a SINGLE entry runs extract →
 * jats → galleys exactly as a whole issue does: no Python changes, no new stage.
 *
 * 🛑 BUT `split` IS SKIPPED, for three reasons measured against the real
 * pipeline on a generated article PDF (scripts/dev/make-article-pdf.py):
 *
 *   - `split_issue.sh` reads the volume and issue off the PDF's COVER. An
 *     article PDF has no cover, so it resolves to `output/0.0/` and fails. A
 *     rebuild creates `output/<vol>.<iss>/` itself.
 *
 *   - `split_pdf` ON THE ENTRY IS WHAT MAKES THE ARTICLE VISIBLE. Without it
 *     `article_pdf()` in lib/paths.py returns None, pipe1d silently skips the
 *     article, and the stage still reports "ok". So the field is set here.
 *
 *   - The layout model classifies by FONT: a title must be SANS BOLD >= 14pt
 *     (TITLE_MIN_SIZE). A serif title, the usual Word export, fails the audit
 *     with "no title line found".
 *
 * So a rebuild is an ordinary build row with `article_id` set, and inherits the
 * work directory, the stage runner, the polling, the log, the working-folder
 * download and the pipeline's one-at-a-time limit.
 */

export type RebuildTarget = {
  articleId: string;
  title: string;
  /** The article's own section, so the rebuilt entry keeps its running order. */
  section: string;
  authors: string | null;
  volume: number | null;
  issue: number | null;
  /** How many pages the article runs to in the issue, if it can be worked out. */
  expectedPages: number | null;
};

/**
 * The one-entry toc.json a rebuild runs against.
 *
 * 🛑 `pdf_page_start`/`_end` ARE 0-BASED PDF INDICES, not printed page numbers
 * (docs/journal-toc-guide.md, and split2_split_pdf.py feeds them straight to
 * PyMuPDF's `insert_pdf(from_page=)`). The uploaded file is the article and
 * nothing else, so the range is the whole file: 0 to pageCount - 1. Getting this
 * wrong by one is the single easiest mistake here and it silently drops the
 * article's first or last page.
 */
export function singleArticleToc(
  target: RebuildTarget,
  opts: { sourcePdf: string; pageCount: number; date?: string; splitPdf: string },
) {
  if (opts.pageCount < 1) throw new ServiceError("invalid", "That PDF has no pages.");
  return {
    source_pdf: opts.sourcePdf,
    volume: target.volume ?? 0,
    issue: target.issue ?? 0,
    date: opts.date ?? "",
    total_pdf_pages: opts.pageCount,
    articles: [
      {
        title: target.title,
        authors: target.authors,
        section: target.section,
        pdf_page_start: 0,
        pdf_page_end: opts.pageCount - 1,
        // 🛑 WITHOUT THIS pipe1d SKIPS THE ARTICLE IN SILENCE and the stage
        // still reports ok. Split normally writes it; a rebuild does not run split.
        split_pdf: opts.splitPdf,
      },
    ],
  };
}

/** What is being replaced, gathered once so the checks and the toc agree. */
export async function rebuildTarget(actor: Actor, articleId: string): Promise<RebuildTarget> {
  assertSection(actor, "journal", "write");

  const [row] = await db
    .select({
      id: journalArticles.id,
      title: journalArticles.title,
      section: journalSections.title,
      volume: journalIssues.volume,
      issue: journalIssues.number,
      firstPage: journalArticles.firstPage,
      lastPage: journalArticles.lastPage,
    })
    .from(journalArticles)
    .leftJoin(journalSections, eq(journalSections.id, journalArticles.sectionId))
    .leftJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
    .where(eq(journalArticles.id, articleId))
    .limit(1);

  if (!row) throw new ServiceError("not_found", "No such article.");

  // firstPage/lastPage are the PRINTED page numbers off the contents page, not
  // PDF indices — so the count is inclusive, and it is only a sanity figure for
  // the checks, never fed back into the toc.
  const expectedPages =
    row.firstPage != null && row.lastPage != null && row.lastPage >= row.firstPage ? row.lastPage - row.firstPage + 1 : null;

  // The real byline, so the extractor has the same names to find on the page
  // that the record already holds. Nothing here re-imports metadata — a rebuild
  // replaces the text and the galleys only — but a wrong byline in the toc makes
  // the extraction worse for no reason.
  const authorRows = await db
    .select({ name: bylineName })
    .from(articleAuthors)
    .innerJoin(journalAuthors, eq(journalAuthors.id, articleAuthors.authorId))
    .where(eq(articleAuthors.articleId, row.id))
    .orderBy(asc(articleAuthors.position));

  return {
    articleId: row.id,
    title: row.title,
    // A section is required by the validator. An article with none is filed
    // under Articles, which is what the importer does for an unsectioned piece.
    section: row.section ?? "Articles",
    authors: authorRows.length ? authorRows.map((a) => a.name).join(", ") : null,
    volume: row.volume,
    issue: row.issue,
    expectedPages,
  };
}

/**
 * The build for this article that is still occupying the pipeline, if any.
 *
 * 🛑 STATUS-FILTERED. The row SURVIVES a commit as `discarded`, so an
 * unfiltered check would tell a screen opening this article a week later that
 * its build was still in progress and, because the artefacts are kept for
 * fourteen days, would hand it a finished plan and offer to add the article a
 * second time.
 */
export async function liveRebuildFor(actor: Actor, articleId: string) {
  assertSection(actor, "journal", "read");
  const [row] = await db
    .select()
    .from(journalIssueBuilds)
    .where(and(eq(journalIssueBuilds.articleId, articleId), inArray(journalIssueBuilds.status, ACTIVE_STATUSES)))
    .limit(1);
  return row ?? null;
}

/**
 * The build the plan and the commit work on: the article's newest, live or
 * failed (so the failure is said). A discarded or published one is finished,
 * and an older one is never read: its files are the previous upload's.
 */
async function rebuildInHand(actor: Actor, articleId: string) {
  assertSection(actor, "journal", "read");
  const [build] = await db.select().from(journalIssueBuilds).where(eq(journalIssueBuilds.articleId, articleId)).orderBy(desc(journalIssueBuilds.createdAt)).limit(1);
  if (!build || (build.status !== "failed" && !(ACTIVE_STATUSES as string[]).includes(build.status))) {
    throw new ServiceError("not_found", "There is no rebuild in progress for this article.");
  }
  return build;
}

/** Slug the way split2_split_pdf.py slugs, so the filename matches its convention. */
export function articleSlug(title: string): string {
  return title
    .replace(/^Book Review:\s*/i, "book-review-")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
}

/** The directory split would have made: `37.2`, or bare `37` for volumes 1-5. */
export function issueDirName(volume: number, issue: number): string {
  return volume <= 5 && issue === 1 ? String(volume) : `${volume}.${issue}`;
}

/**
 * Start rebuilding one article from an uploaded PDF.
 *
 * Lays the work directory out exactly as `split` would have left it, then runs
 * extract. See the header for why split itself cannot run.
 */
export async function startArticleRebuild(
  actor: Actor,
  articleId: string,
  file: { name: string; bytes: Uint8Array },
  opts: { titleProvisional?: boolean } = {},
): Promise<IssueBuild> {
  const target = await rebuildTarget(actor, articleId);
  if (target.volume == null || target.issue == null) {
    throw new ServiceError("invalid", "This article is not in an issue, so there is nowhere to rebuild it.");
  }

  // Page count before the row exists: an unreadable PDF should not occupy the
  // one active build slot.
  let pageCount: number;
  try {
    pageCount = (await PDFDocument.load(file.bytes, { updateMetadata: false })).getPageCount();
  } catch {
    throw new ServiceError("invalid", "That file could not be opened as a PDF.");
  }
  if (pageCount < 1) throw new ServiceError("invalid", "That PDF has no pages.");

  // 🛑 REFUSE A FILE THAT IS BYTE-FOR-BYTE THE ONE ALREADY THERE. Identical
  // bytes cannot be a different correction, so this has no false positive; the
  // rebuild would only add a revision recording that nothing changed. Never a
  // "the text looks the same" check: a real correction can differ by one
  // character, and any similarity threshold would eventually refuse one.
  const [live] = await db
    .select({ fileKey: articleGalleys.fileKey })
    .from(articleGalleys)
    .where(and(eq(articleGalleys.articleId, articleId), eq(articleGalleys.format, "pdf")))
    .limit(1);
  if (live) {
    const current = await getObject(live.fileKey);
    if (current && current.length === file.bytes.length && sha256(current) === sha256(file.bytes)) {
      throw new ServiceError(
        "invalid",
        "That is the same file as the article's current PDF, byte for byte, so there is nothing to rebuild. If you meant to upload a corrected version, check you exported it.",
      );
    }
  }

  const build = await startIssueBuild(actor, { sourceFilename: file.name, articleId, titleProvisional: opts.titleProvisional });

  // 🛑 Everything past this point must clean up: the row holds the one active
  // slot, so a failure between here and a usable build would block every future
  // upload with nothing on screen to discard. Same rule as the issue upload.
  try {
    await prepareBuild(build.id);

    // basename(), because the multipart filename is attacker-controlled and
    // join() resolves a traversal. Same defence as the issue route.
    const safeName = basename(file.name).replace(/^\.+/, "") || "article.pdf";
    const work = buildWorkDir(build.id);
    await writeFile(join(work, "input", safeName), file.bytes);

    // The layout split would have produced. The issue directory has to exist
    // before the toc can be written — the server refuses a toc with nowhere to
    // put it — and split cannot make it, because it reads the volume off a
    // cover this PDF does not have.
    const dir = issueDirName(target.volume, target.issue);
    const issueDir = join(work, "output", dir);
    await mkdir(issueDir, { recursive: true });

    const splitPdf = `01-${articleSlug(target.title)}.pdf`;
    await writeFile(join(issueDir, splitPdf), file.bytes);

    await writeToc(
      build.id,
      singleArticleToc(target, { sourcePdf: join(work, "input", safeName), pageCount, splitPdf }),
    );

    await markBuilding(build.id, "extract");
    await startStage(build.id, "extract");
  } catch (e) {
    await discardIssueBuild(actor, build.id).catch(() => {});
    throw e;
  }

  return build;
}

/**
 * A holding name for an article that has not been read yet.
 *
 * The office's own filename, because during the minute the build runs it is the
 * one string that tells them WHICH upload they are looking at. It is replaced by
 * the title read out of the PDF the moment they approve it, and the slug is
 * re-minted with it — so nothing published ever carries this.
 */
export function provisionalTitleFor(filename: string): string {
  const stem = basename(filename).replace(/\.pdf$/i, "").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  // articleSlug() must not come back empty — it names the artefacts on disk.
  return stem && articleSlug(stem) ? stem : "Untitled article";
}

/**
 * Add an article to an issue by uploading its PDF, and start reading it.
 *
 * 🛑 ONE CALL, BECAUSE THE HALVES MUST NOT COME APART. The record exists only to
 * give the pipeline somewhere to put its work, so an article without a running
 * build is a junk row. The build slot is one global lock shared with
 * whole-issue builds, so a second client call would fail routinely.
 *
 * So everything that can be checked is checked BEFORE the record is written, and
 * anything that fails after it is written takes the record with it.
 */
export async function addArticleFromPdf(
  actor: Actor,
  input: { issueId: string; sectionId?: string; file: { name: string; bytes: Uint8Array } },
): Promise<{ articleId: string; build: IssueBuild }> {
  assertSection(actor, "journal", "write");

  // ── Everything that can fail without leaving a trace, first ───────────────
  if (!isPipelineConfigured()) {
    throw new ServiceError(
      "invalid",
      "The journal pipeline is not configured on this deployment, so a PDF cannot be read. Add the article by hand instead.",
    );
  }

  const [issue] = await db
    .select({ id: journalIssues.id, volume: journalIssues.volume, number: journalIssues.number })
    .from(journalIssues)
    .where(eq(journalIssues.id, input.issueId))
    .limit(1);
  if (!issue) throw new ServiceError("not_found", "No such issue.");
  // The same requirement startArticleRebuild enforces, checked here so it is
  // reported against the issue the office picked rather than against an article
  // that would not exist yet.
  if (issue.volume == null || issue.number == null) {
    throw new ServiceError("invalid", "That issue has no volume and number yet, so there is nowhere to lay the article out.");
  }

  try {
    if ((await PDFDocument.load(input.file.bytes, { updateMetadata: false })).getPageCount() < 1) {
      throw new ServiceError("invalid", "That PDF has no pages.");
    }
  } catch (e) {
    if (e instanceof ServiceError) throw e;
    throw new ServiceError("invalid", "That file could not be opened as a PDF.");
  }

  // ── Past here a record exists, so past here everything cleans up ──────────
  const { id: articleId } = await createArticle(actor, provisionalTitleFor(input.file.name), {
    issueId: input.issueId,
    sectionId: input.sectionId,
  });

  try {
    const build = await startArticleRebuild(actor, articleId, input.file, { titleProvisional: true });
    return { articleId, build };
  } catch (e) {
    // The article was never anything but scaffolding for a build that did not
    // start. Leaving it behind is the defect, not the tidying.
    await deleteArticle(actor, articleId).catch(() => {});
    throw e;
  }
}

/** Strip tags for the completeness checks and the diff. */
function textOf(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export type RebuildPlan = {
  articleId: string;
  buildId: string;
  checks: PdfCheck[];
  /** Blocking problems; the confirm route refuses while any remain. */
  refusals: PdfCheck[];
  before: { chars: number; references: number };
  after: { chars: number; references: number; pageCount: number };
  extractedTitle: string | null;
  /** First 600 characters, so the office can see it is the right article. */
  preview: string;
  /**
   * This is a first publication, not a correction.
   *
   * 🛑 COMPUTED HERE SO THE SCREEN AND THE COMMIT CANNOT DISAGREE about what
   * "empty" means: the panel asks for a reason and the commit enforces it.
   */
  isAddition: boolean;
  /** The article's PDF as this plan was made beside, to hand back on publish. */
  currentPdf: string | null;
  /**
   * What the PDF says about itself — for CHECKING, not for trusting.
   *
   * Null when the JATS artefact is missing or unreadable, which is the only
   * state in which the office has to type the metadata itself.
   */
  derived: DerivedMetadata | null;
  /**
   * Renditions this rebuild would overwrite that the office put there ITSELF.
   *
   * 🛑 WHY THE PROVENANCE COLUMN EXISTS. A rebuild regenerates every rendition
   * from the PDF, so without it a hand-corrected full text is overwritten in
   * silence. Empty on almost every rebuild; when it is not, the screen says so
   * before anyone presses the button.
   */
  overrides: { format: "pdf" | "jats" | "html"; provenanceAt: string | null }[];
};

/**
 * The article's own front matter, read out of the JATS the pipeline just built.
 *
 * Offered on a first publication only, where these are the fields the office
 * would otherwise type from the printed page. A correction takes only
 * `.references` from the JATS: a re-typeset PDF must not quietly rename a
 * published article.
 */
export type DerivedMetadata = {
  title: string | null;
  subtitle: string | null;
  abstract: string | null;
  authors: { name: string; orcid: string | null; affiliation: string | null }[];
  /** Printed pages, vetted by `usablePages` — see the note in the commit. */
  firstPage: number | null;
  lastPage: number | null;
  /**
   * 🛑 EVIDENCE ONLY — NEVER WRITTEN FROM HERE. A DOI is a registration Harbour
   * makes and deposits, and `services/doi.ts` owns both minting it and knowing
   * whether it has been deposited. Shown on the check screen so the office can
   * see the file carries one; assigned afterwards by the DOI controls.
   */
  doi: string | null;
};

/** The fields the office looked at and approved. Written only on an addition. */
export type ApprovedMetadata = {
  title: string;
  subtitle: string | null;
  abstract: string | null;
  authors: { name: string; orcid: string | null; affiliation: string | null }[];
  firstPage: number | null;
  lastPage: number | null;
};

/** Read the pipeline's JATS, or null if it is missing or will not parse. */
function readDerived(jatsXml: string): { parsed: JatsArticle; derived: DerivedMetadata } | null {
  if (!jatsXml.trim()) return null;
  let parsed: JatsArticle;
  try {
    parsed = parseJats(jatsXml);
  } catch {
    // A JATS file the parser refuses is not a reason to fail the build — the
    // PDF, the galley and the body text are all still good. It only means the
    // office types the front matter itself, which is the fallback anyway.
    return null;
  }
  return {
    parsed,
    derived: {
      title: parsed.title?.trim() || null,
      subtitle: parsed.subtitle,
      abstract: parsed.abstract,
      authors: parsed.authors.map((a) => ({ name: a.name, orcid: a.orcid, affiliation: a.affiliation })),
      ...usablePages(parsed.firstPage, parsed.lastPage),
      doi: parsed.doi,
    },
  };
}

/**
 * Has this article ever had content?
 *
 * An article with no body text and no renditions has no previous version: there
 * is nothing to archive and no correction to explain. That is the state the
 * office is in every time it adds an article, because an article record is
 * created empty and filled from its PDF afterwards.
 *
 * 🛑 CONSERVATIVE ON PURPOSE — it must never say "empty" about an article that
 * has something to lose. Getting it wrong the safe way costs a revision row
 * nobody wanted; getting it wrong the other way skips the archive of a real
 * published version, which is unrecoverable. So both facts have to be absent,
 * and any body text at all counts as content.
 */
async function articleIsEmpty(articleId: string): Promise<boolean> {
  const [row] = await db
    .select({ bodyHtml: journalArticles.bodyHtml })
    .from(journalArticles)
    .where(eq(journalArticles.id, articleId))
    .limit(1);
  if (!row || row.bodyHtml?.trim()) return false;
  const [{ count = 0 } = { count: 0 }] = await db
    .select({ count: countDistinct(articleGalleys.id) })
    .from(articleGalleys)
    .where(eq(articleGalleys.articleId, articleId));
  return Number(count) === 0;
}

/** Where the finished artefacts sit once extract and jats have run. */
async function artefactPaths(build: { id: string }, target: RebuildTarget) {
  const dir = join(buildWorkDir(build.id), "output", issueDirName(target.volume ?? 0, target.issue ?? 0));
  const stem = `01-${articleSlug(target.title)}`;
  return {
    // 🛑 post.html, NOT galley.html: pipe4 lifts the references out of the
    // galley into the JATS, so the galley has no references to check against.
    post: join(dir, `${stem}.post.html`),
    // 🛑 THE TITLE ONLY SURVIVES IN raw.html. pipe2 strips it from post.html
    // as toc metadata, so the "first heading" of post.html is the BYLINE. The
    // h1 in raw.html is what the layout model classified as the title line on
    // the PDF's first page: evidence about the file, not an echo of the toc.
    raw: join(dir, `${stem}.raw.html`),
    galley: join(dir, `${stem}.galley.html`),
    jats: join(dir, `${stem}.jats.xml`),
    pdf: join(dir, `${stem}.pdf`),
  };
}

/**
 * The next stage that still has work to do, or null when everything is present.
 * Decided by which artefacts exist rather than by a status column, so a retry
 * picks up where it stopped.
 */
async function nextRebuildStage(paths: { post: string; jats: string; galley: string }) {
  const has = async (p: string) => Boolean(await readFile(p).catch(() => null));
  if (!(await has(paths.post))) return "extract" as const;
  if (!(await has(paths.jats))) return "jats" as const;
  if (!(await has(paths.galley))) return "galleys" as const;
  return null;
}

/** What the rebuild produced, checked against what is there now. */
export async function articleRebuildPlan(
  actor: Actor,
  articleId: string,
  /** False for a key's read: no stage is started. */
  { startStages = true } = {},
): Promise<RebuildPlan | null> {
  assertSection(actor, "journal", "write");
  const build = await rebuildInHand(actor, articleId);
  const target = await rebuildTarget(actor, articleId);
  const paths = await artefactPaths(build, target);

  // 🛑 SAY IT FAILED. Otherwise the plan route answers 400 "not ready" for a
  // build that has already given up, and the screen polls until it times
  // out, hiding the error the pipeline reported.
  if (build.status === "failed") {
    throw new ServiceError(
      "invalid",
      build.error?.trim()
        ? `The rebuild failed: ${build.error.trim()}`
        : "The rebuild failed. Open Journal → New issue for the pipeline log.",
    );
  }

  // 🛑 DRIVE THE WHOLE CHAIN, not just extract. The text, the JATS and the
  // HTML galley are regenerated TOGETHER, or the commit leaves new body text
  // beside the OLD galleys.
  //
  // The pipeline holds a global run lock (a stage asked for while another
  // runs gets a 409), so each poll of this route advances the chain by one.
  const stage = await nextRebuildStage(paths);
  if (stage) {
    if (startStages && (build.status !== "building" || build.stage !== stage)) {
      await markBuilding(build.id, stage);
      await startStage(build.id, stage).catch(() => {});
    }
    return null; // still running — not an error, so not a 4xx
  }

  const post = await readFile(paths.post, "utf8").catch(() => null);
  if (post == null) return null;
  const jats = await readFile(paths.jats, "utf8").catch(() => "");
  const read = readDerived(jats);
  // 🛑 The count shown is the count the commit writes
  // (`parseJats(...).references`). The `<ref` regex is only the fallback
  // for a JATS the parser refuses.
  const references = read ? read.parsed.references.length : (jats.match(/<ref\b/g) ?? []).length;

  const [current] = await db
    .select({ bodyHtml: journalArticles.bodyHtml })
    .from(journalArticles)
    .where(eq(journalArticles.id, articleId))
    .limit(1);
  const [{ count: currentRefs } = { count: 0 }] = await db
    .select({ count: countDistinct(citations.id) })
    .from(citations)
    .where(eq(citations.articleId, articleId));

  const text = textOf(post);
  const pdfBytes = await readFile(paths.pdf).catch(() => null);
  let pageCount = 0;
  if (pdfBytes) {
    pageCount = await PDFDocument.load(pdfBytes, { updateMetadata: false })
      .then((d) => d.getPageCount())
      .catch(() => 0);
  }

  const raw = await readFile(paths.raw, "utf8").catch(() => "");
  const heading = raw.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const extractedTitle = heading ? textOf(heading[1]!) || null : null;

  const isAddition = await articleIsEmpty(articleId);

  const checks = checkArticlePdf(
    { extractedTitle, text, referenceCount: references, pageCount },
    {
      title: target.title,
      expectedPages: target.expectedPages,
      currentReferenceCount: Number(currentRefs),
      isAddition,
      // Recorded when the build started, by the code that chose the
      // placeholder — not inferred here from the shape of the string.
      titleIsProvisional: build.articleTitleProvisional,
    },
  );

  return {
    articleId,
    buildId: build.id,
    checks,
    refusals: refusals(checks),
    before: { chars: textOf(current?.bodyHtml ?? "").length, references: Number(currentRefs) },
    after: { chars: text.length, references, pageCount },
    extractedTitle,
    preview: text.slice(0, 600),
    isAddition,
    currentPdf: await livePdfHash(articleId),
    // Offered on an addition only. A correction does not re-import metadata
    // (see the commit's header), so the office is not asked to approve it.
    derived: isAddition ? (read?.derived ?? null) : null,
    // Never the PDF: a rebuild starts from a new one, so it always replaces it.
    overrides: (await listGalleys(articleId))
      .filter((g) => g.provenance === "uploaded" && g.format !== "pdf")
      .map((g) => ({ format: g.format, provenanceAt: g.provenanceAt })),
  };
}

/**
 * Write what the rebuild produced onto the article.
 *
 * Two cases, and the difference is whether there is a previous version.
 *
 * REPLACING. Order matters and is not negotiable: supersede FIRST (which copies
 * the current files aside and refuses if it cannot), then overwrite. The live
 * galley keys are fixed per article, so writing before archiving destroys the
 * old version. The reason is mandatory — it is the record of the correction.
 *
 * ADDING. An empty article has nothing to archive, so supersede is skipped and
 * no reason is asked for. 🛑 IT IS SKIPPED, NOT MERELY UNLABELLED. supersede
 * does not throw on an article with no galleys, so it would record a revision
 * of a version that never existed and list it under "Previous versions".
 *
 * 🛑 IT NEVER SILENTLY OVERWRITES A RENDITION THE OFFICE UPLOADED.
 * `keepUploaded` names the formats to leave alone, ticked by somebody in front
 * of a plan that named the file and its date. The default is to regenerate;
 * the exception is asked for every time, and is validated against what is
 * actually uploaded, so a stale or invented tick cannot preserve a file nobody
 * overrode.
 */
export async function commitArticleRebuild(
  actor: Actor,
  articleId: string,
  /** `buildId` is the plan's: the build the person checked. */
  opts: { buildId: string; reason: string; metadata?: ApprovedMetadata; keepUploaded?: ("pdf" | "jats" | "html")[]; currentPdf?: string },
): Promise<{ revisionId: string | null }> {
  assertSection(actor, "journal", "write");
  // 🛑 ONLY THE BUILD THE PERSON WAS SHOWN. Asked first, so a later upload is
  // neither published nor carried on by this press.
  const replaced = () => new ServiceError("invalid", "This article's PDF was replaced while you were checking it: check it again.");
  if ((await rebuildInHand(actor, articleId)).id !== opts.buildId) throw replaced();
  const plan = await articleRebuildPlan(actor, articleId);
  if (!plan) throw new ServiceError("invalid", "The rebuild has not finished yet.");
  if (plan.buildId !== opts.buildId) throw replaced();
  if (plan.refusals.length) {
    throw new ServiceError("invalid", plan.refusals.map((r) => r.message).join(" "));
  }
  if (!plan.isAddition && !opts.reason?.trim()) {
    throw new ServiceError("invalid", "Say why this article is being replaced — it is the record of the correction.");
  }
  // An iD the office typed on the check screen is refused here, as the author
  // screen refuses it, rather than dropped on the way to the author record.
  for (const a of plan.isAddition ? (opts.metadata?.authors ?? []) : []) {
    const refused = orcidError(a.orcid, a.name.trim());
    if (refused) throw new ServiceError("invalid", refused);
  }

  const build = { id: plan.buildId };
  const target = await rebuildTarget(actor, articleId);
  const paths = await artefactPaths(build, target);

  // 🛑 INTERSECTED WITH WHAT IS ACTUALLY UPLOADED, not taken on trust. The tick
  // is a claim about the article's current state made on a screen that may be
  // minutes old, and the plan it was ticked against is re-read above. A format
  // that is no longer an override — or was never one — must not be able to skip
  // a regeneration, because "keep it" would then mean "leave the old generated
  // file in place beside a new PDF", which is the divergence this whole flow
  // exists to prevent.
  const overridden = new Set(plan.overrides.map((o) => o.format));
  const keep = new Set((opts.keepUploaded ?? []).filter((f) => overridden.has(f)));

  const files: { format: "pdf" | "jats" | "html"; path: string; mime: string }[] = [
    { format: "pdf", path: paths.pdf, mime: "application/pdf" },
    { format: "jats", path: paths.jats, mime: "application/xml" },
    { format: "html", path: paths.galley, mime: "text/html" },
  ];
  // Held as "Replace only the PDF" holds it, and only over the PDF the plan
  // showed: one replaced since is not written over unseen.
  const revisionId = await overArticlePdf(articleId, opts.currentPdf ?? plan.currentPdf, replaced().message, async () => {
    const revisionId = plan.isAddition ? null : await supersedeArticle(actor, articleId, { reason: opts.reason.trim() });
    for (const f of files) {
      if (keep.has(f.format)) continue;
      const bytes = await readFile(f.path).catch(() => null);
      if (!bytes) continue;
      // uploadGalley writes to the LIVE key, which is why supersede runs first.
      // On an addition the key is unoccupied.
      //
      // provenance "generated": this file came out of the pipeline just now.
      // Regenerating over an override clears the mark, correctly: the bytes
      // really are derived again.
      //
      // 🛑 THE HTML RENDITION IS SANITISED ON THE WAY IN; THE PDF AND JATS ARE
      // NOT AND MUST NOT BE. `api/journal/galley/[id]` serves an html galley
      // INLINE as `text/html` from Harbour's own origin, with only the route's
      // sandboxed CSP in front of a `<script>`. Pipeline output is untrusted:
      // the pipeline is a PDF parser with a real CVE history
      // (services/pipeline-client.ts) reading a file somebody sent the Society.
      // `overrideHtmlGalley` stores clean bytes the same way.
      const raw = new Uint8Array(bytes);
      const res = await uploadGalley(actor, articleId, f.format, f.format === "html" ? sanitizeArticleHtmlBytes(raw) : raw, "generated", f.mime);
      if (!res.ok) {
        throw new ServiceError(
          "invalid",
          `The rebuilt ${f.format.toUpperCase()} could not be stored (${res.reason ?? "unknown"}).${
            plan.isAddition ? " The article has not been changed." : " The previous version is kept as a revision."
          }`,
        );
      }
    }
    return revisionId;
  });

  // 🛑 KEEPING THE HTML MEANS KEEPING THE BODY TOO. The reader reads
  // `body_html`; the HTML galley is a download. `overrideHtmlGalley` writes
  // both from the same bytes, so rewriting the body while keeping the
  // uploaded galley would show the machine's text beside a hand-corrected
  // override.
  //
  // 🛑 AND IT IS ALLOWLIST-SANITISED, as in the importer and the override.
  // `body_html` is rendered with `set:html` on pages/journal/[slug].astro
  // and `dangerouslySetInnerHTML` in the Archive Checker, and post.html is
  // untrusted pipeline output.
  //
  // No refusal on an empty result, unlike `overrideHtmlGalley`: a rebuild
  // cannot get here with an empty body (`checkArticlePdf` refuses below
  // MIN_ARTICLE_CHARS and `plan.refusals` throws at the top of this function).
  if (!keep.has("html")) {
    const post = sanitizeArticleHtml(await readFile(paths.post, "utf8"));
    await db.update(journalArticles).set({ bodyHtml: post }).where(eq(journalArticles.id, articleId));
  }

  // The citations TABLE is what the public article page renders and what
  // doi.ts deposits, so it is replaced wholesale from the new JATS, as the
  // issue importer does. Skipped only when the JATS artefact is absent,
  // which is also when the old JATS galley stays live: the two stay in step.
  const jatsXml = await readFile(paths.jats, "utf8").catch(() => null);
  if (jatsXml != null) {
    const refs = parseJats(jatsXml).references;
    // One transaction: a crash between delete and insert would leave a live
    // corrected article with an EMPTY reference list, silently.
    await db.transaction(async (tx) => {
      await replaceArticleCitations(tx, articleId, refs);
    });
  }

  // 🛑 METADATA LAST, AND ONLY ON AN ADDITION.
  //
  // LAST because every artefact path above is stemmed from the article's
  // CURRENT title (`01-<articleSlug(title)>`), so renaming first makes the
  // reads miss and the commit silently write nothing.
  //
  // ONLY ON AN ADDITION because a correction must not re-import its front
  // matter: a re-typeset PDF would quietly rename a published article,
  // change its byline, or move its pages, with no record of it.
  if (plan.isAddition && opts.metadata) await writeApprovedMetadata(articleId, opts.metadata);

  // The build is finished. `discarded` rather than `published`: no ISSUE was
  // published — one article was corrected or filled in — and leaving the row
  // active would hold the one-at-a-time slot for ever.
  await discardIssueBuild(actor, build.id).catch(() => {});
  return { revisionId };
}

/**
 * Write the front matter the office checked onto a first publication.
 *
 * The rules are the issue importer's, because this is the same act on one
 * article rather than twenty and they must not drift apart:
 *   · authors are found or created by name, and an ORCID the author VERIFIED
 *     is never overwritten by one asserted in a JATS file (`upsertJatsAuthors`);
 *   · page numbers go through `usablePages`, which refuses an impossible range
 *     rather than depositing it to Crossref;
 *   · no DOI is written — see the note on `DerivedMetadata.doi`.
 *
 * 🛑 THE SLUG IS RE-MINTED HERE, and that is safe exactly once. The article was
 * created moments ago with a PROVISIONAL title — a filename, or whatever the
 * office typed to get to the upload — and `createArticle` mints the public slug
 * from it. Leaving it would publish the paper at a URL named after somebody's
 * export settings. A slug is a promise only once it has been published, and an
 * addition is by definition the moment before that.
 */
async function writeApprovedMetadata(articleId: string, meta: ApprovedMetadata): Promise<void> {
  const title = meta.title.trim() || "Untitled";
  await withUniqueRetry(async () => {
    const slug = await uniqueSlug(slugify(title, "article"), (s) => journalSlugTaken(s, articleId));
    await db
      .update(journalArticles)
      .set({
        title,
        subtitle: meta.subtitle?.trim() || null,
        abstract: meta.abstract?.trim() || null,
        slug,
        ...usablePages(meta.firstPage, meta.lastPage),
      })
      .where(eq(journalArticles.id, articleId));
  });

  // Replaced wholesale, by position — the same idiom as the importer, and the
  // byline the office approved is the whole of the truth about who wrote it.
  const ids = await upsertJatsAuthors(
    meta.authors
      .filter((a) => a.name.trim())
      .map((a) => ({
        name: a.name.trim(),
        // The parser splits these; nothing downstream of here reads them, and
        // inventing a split from a corrected name would be worse than not.
        given: "",
        surname: a.name.trim(),
        orcid: a.orcid?.trim() || null, // normalised by upsertJatsAuthors
        affiliation: a.affiliation?.trim() || null,
      })),
  );
  // A printed name already on a byline that stays is kept.
  await replaceByline(
    db,
    articleId,
    meta.authors.flatMap((a) => ids.get(authorKey(a.name.trim())) ?? []),
  );
}


function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
