import { createHash } from "node:crypto";

import { and, eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";

import { db } from "../db/client.js";
import { articleGalleys, journalArticles } from "../db/schema/index.js";
import { checkReplacementPdf, refusals, type PdfCheck } from "../lib/article-pdf-checks.js";
import { UUID_RE } from "../lib/ids.js";
import { overArticlePdf, supersedeArticle } from "./article-revisions.js";
import { recordAudit } from "./audit.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { uploadGalley, type GalleyProvenance } from "./galleys.js";
import { isPast } from "./journal.js";
import { extractPdfText, PdfTooLargeError, type PdfLimits } from "./pdf-text.js";
import { getObject, readObject } from "./storage.js";

/**
 * Two corrections to a published article that change one thing and nothing
 * else: its printed page numbers, and its PDF. The article screen, the agent
 * tools and the operator scripts all make them here.
 *
 * 🛑 NEITHER SENDS ANYTHING TO CROSSREF. The record registered there carries
 * the page range, so changing it marks a deposited DOI `stale`, which the screen
 * and the re-deposit both read. The PDF is not in that record.
 *
 * 🛑 NEITHER TOUCHES THE WEB TEXT, the references, the JATS or the running
 * order (`toc_position`, set by hand).
 */

export type PageRange = { firstPage: number | null; lastPage: number | null };

const MAX_PAGE = 99_999;
const NO_ARTICLE = "No such article.";
const PDF_CHANGED = "The PDF has changed since.";
/** Far past any article: the longest whole issue is 246 pages and 634,000
 *  characters of text. */
const PDF_LIMITS: PdfLimits = { maxPages: 400, maxChars: 1_500_000 };
const TOO_LARGE: Record<string, string> = { pages: "That PDF is too long to be one article.", text: "That PDF holds too much text to be one article." };
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const sameRange = (a: PageRange, b: PageRange): boolean => a.firstPage === b.firstPage && a.lastPage === b.lastPage;

/** A page range as typed, or why not. Both empty is an article with no printed
 *  pages. Unlike `usablePages`, which tidies an import, a wrong one is refused. */
export function readPageRange(first: unknown, last: unknown): PageRange {
  const page = (v: unknown): number | null => {
    if (v === null || v === undefined || (typeof v === "string" && !v.trim())) return null;
    const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
    if (!Number.isInteger(n) || n < 1 || n > MAX_PAGE) throw new ServiceError("invalid", "A page number is a whole number, 1 or more.");
    return n;
  };
  const range = { firstPage: page(first), lastPage: page(last) };
  if ((range.firstPage === null) !== (range.lastPage === null)) throw new ServiceError("invalid", "Give both the first and the last page.");
  if (range.firstPage !== null && range.lastPage! < range.firstPage) throw new ServiceError("invalid", "The last page is before the first.");
  return range;
}

/**
 * Set an article's printed page numbers. `expected` is the range the caller
 * read: if the article holds another by now, nothing is written.
 */
export async function setArticlePages(
  actor: Actor,
  articleId: string,
  to: PageRange,
  opts: { expected?: PageRange } = {},
): Promise<{ before: PageRange; after: PageRange; changed: boolean; published: boolean; doiStatus: (typeof journalArticles.$inferSelect)["doiStatus"] }> {
  assertSection(actor, "journal", "write");
  const after = readPageRange(to.firstPage, to.lastPage);
  if (!UUID_RE.test(articleId)) throw new ServiceError("not_found", NO_ARTICLE);
  const done = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ title: journalArticles.title, firstPage: journalArticles.firstPage, lastPage: journalArticles.lastPage, doi: journalArticles.doi, doiStatus: journalArticles.doiStatus, publishedAt: journalArticles.publishedAt })
      .from(journalArticles)
      .where(eq(journalArticles.id, articleId))
      .for("update");
    if (!row) throw new ServiceError("not_found", NO_ARTICLE);
    const before = { firstPage: row.firstPage, lastPage: row.lastPage };
    if (opts.expected && !sameRange(before, opts.expected)) throw new ServiceError("invalid", "The page numbers have changed since.");
    if (sameRange(before, after)) return { title: row.title, before, changed: false, published: isPast(row.publishedAt), doiStatus: row.doiStatus };
    const deposited = row.doi !== null && (row.doiStatus === "registered" || row.doiStatus === "submitted");
    const doiStatus = deposited ? ("stale" as const) : row.doiStatus;
    await tx.update(journalArticles).set({ ...after, doiStatus }).where(eq(journalArticles.id, articleId));
    return { title: row.title, before, changed: true, published: isPast(row.publishedAt), doiStatus };
  });
  if (done.changed) {
    await recordAudit({
      actor,
      action: "journal.article.pages_changed",
      subjectLabel: done.title,
      detail: { articleId, from: rangeWords(done.before), to: rangeWords(after) },
    });
  }
  return { before: done.before, after, changed: done.changed, published: done.published, doiStatus: done.doiStatus };
}

const rangeWords = (r: PageRange): string => (r.firstPage === null ? "none" : `${r.firstPage}-${r.lastPage ?? "?"}`);

export type ArticlePdfPlan = {
  /** The file is the one the article has already. */
  same: boolean;
  /** The PDF these checks were made beside, to hand back when replacing it. */
  current: string | null;
  /** Dated up to today, so the public journal site can hold it. */
  published: boolean;
  pageCount: number;
  sizes: { was: number | null; now: number };
  checks: PdfCheck[];
  refusals: PdfCheck[];
};

/**
 * What replacing the PDF would do, writing nothing. Refuses a file that can't
 * be opened, and an article with no PDF to replace.
 *
 * `reviewed` skips the checks on what the PDF says (title, length, page count):
 * for a file already compared with the printed issue, as the scripts' are.
 */
export async function articlePdfPlan(actor: Actor, articleId: string, bytes: Uint8Array, opts: { reviewed?: boolean } = {}): Promise<ArticlePdfPlan> {
  assertSection(actor, "journal", "write");
  if (!UUID_RE.test(articleId)) throw new ServiceError("not_found", NO_ARTICLE);
  const [article] = await db
    .select({ title: journalArticles.title, firstPage: journalArticles.firstPage, lastPage: journalArticles.lastPage, publishedAt: journalArticles.publishedAt })
    .from(journalArticles)
    .where(eq(journalArticles.id, articleId))
    .limit(1);
  if (!article) throw new ServiceError("not_found", NO_ARTICLE);
  const galleys = await db.select({ format: articleGalleys.format, fileKey: articleGalleys.fileKey }).from(articleGalleys).where(eq(articleGalleys.articleId, articleId));
  const pdf = galleys.find((g) => g.format === "pdf");
  if (!pdf) throw new ServiceError("invalid", "This article has no PDF to replace.");

  const current = await getObject(pdf.fileKey);
  const sizes = { was: current ? current.length : null, now: bytes.length };
  const same = current !== null && Buffer.from(current).equals(Buffer.from(bytes));

  let pageCount = 0;
  let pages: string[] = [];
  try {
    pageCount = (await PDFDocument.load(bytes, { updateMetadata: false })).getPageCount();
    // A copy: pdf.js takes the buffer it is given.
    if (!opts.reviewed) pages = (await extractPdfText(bytes.slice(), PDF_LIMITS)).pages;
  } catch (e) {
    if (e instanceof PdfTooLargeError) throw new ServiceError("invalid", TOO_LARGE[e.message]!);
    // By its words: pdf-lib's error class does not answer to `instanceof`.
    if (e instanceof Error && /is encrypted/i.test(e.message)) throw new ServiceError("invalid", "That PDF is password-protected.");
    throw new ServiceError("invalid", "That file could not be opened as a PDF.");
  }
  if (pageCount < 1) throw new ServiceError("invalid", "That PDF has no pages.");

  const expectedPages = article.firstPage !== null && article.lastPage !== null && article.lastPage >= article.firstPage ? article.lastPage - article.firstPage + 1 : null;
  const checks = opts.reviewed ? [] : checkReplacementPdf(pages, { title: article.title, expectedPages });
  return { same, current: current ? sha256(current) : null, published: isPast(article.publishedAt), pageCount, sizes, checks, refusals: refusals(checks) };
}

/**
 * Replace the article's PDF and nothing else. The one it had is kept first, as
 * an earlier version with the reason; if it can't be, nothing is written.
 *
 * Only over the PDF that was checked (`expected`, or the one there when this
 * call read it).
 */
export async function replaceArticlePdf(
  actor: Actor,
  articleId: string,
  bytes: Uint8Array,
  opts: { reason: string; provenance: GalleyProvenance; reviewed?: boolean; expected?: string },
): Promise<ArticlePdfPlan & { revisionId: string; now: string }> {
  const plan = await articlePdfPlan(actor, articleId, bytes, opts);
  if (plan.same) throw new ServiceError("invalid", "That is the PDF the article has already.");
  if (plan.refusals.length) throw new ServiceError("invalid", plan.refusals.map((r) => r.message).join(" "));
  const reason = opts.reason.trim();
  if (!reason) throw new ServiceError("invalid", "Say why the PDF is being replaced.");
  // Before anything takes the buffer.
  const now = sha256(bytes);
  const old = opts.expected ?? plan.current;
  return overArticlePdf(articleId, old, PDF_CHANGED, async () => {
    const revisionId = await supersedeArticle(actor, articleId, {
      reason,
      changing: ["pdf"],
      action: "journal.article.pdf_replaced",
      write: () => storePdf(actor, articleId, bytes, opts.provenance, { old, now }),
    });
    return { ...plan, revisionId, now };
  });
}

/**
 * Store the new PDF, and where that fails, say what the live file now is. 🛑 A
 * write with no clear answer may still land, even after the live file has read
 * as the old one: the old version is given up only where storage said no and
 * the old file is still the live one.
 */
async function storePdf(actor: Actor, articleId: string, bytes: Uint8Array, provenance: GalleyProvenance, hash: { old: string | null; now: string }): Promise<{ message: string; takeBack: boolean } | null> {
  let refused = false;
  try {
    const res = await uploadGalley(actor, articleId, "pdf", bytes, provenance, undefined, { once: true });
    if (res.ok) return null;
    refused = res.refused === true;
  } catch (e) {
    console.error(`[article-corrections] storing the PDF of ${articleId} failed`, e);
  }
  try {
    const pdf = and(eq(articleGalleys.articleId, articleId), eq(articleGalleys.format, "pdf"));
    const [galley] = await db.select({ fileKey: articleGalleys.fileKey }).from(articleGalleys).where(pdf).limit(1);
    const live = galley ? await readObject(galley.fileKey) : null;
    const liveHash = live?.status === "ok" ? sha256(live.bytes) : null;
    if (refused && liveHash !== null && liveHash === hash.old) return { message: "The PDF could not be stored, so the article keeps the one it had.", takeBack: true };
    if (liveHash === hash.now) {
      // It is there: finish what the failed write did not, and carry on.
      await db.update(articleGalleys).set({ sizeBytes: bytes.length, provenance, provenanceAt: new Date() }).where(pdf);
      return null;
    }
  } catch (e) {
    console.error(`[article-corrections] checking the PDF of ${articleId} failed`, e);
  }
  return { message: "The new PDF may not have been stored. Check the article’s PDF: the one it had is under Previous versions.", takeBack: false };
}
