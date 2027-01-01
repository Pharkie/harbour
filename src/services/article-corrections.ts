import { eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";

import { db } from "../db/client.js";
import { articleGalleys, journalArticles } from "../db/schema/index.js";
import { checkReplacementPdf, refusals, type PdfCheck } from "../lib/article-pdf-checks.js";
import { UUID_RE } from "../lib/ids.js";
import { supersedeArticle } from "./article-revisions.js";
import { recordAudit } from "./audit.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { uploadGalley, type GalleyProvenance } from "./galleys.js";
import { extractPdfText } from "./pdf-text.js";
import { getObject } from "./storage.js";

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
): Promise<{ before: PageRange; after: PageRange; changed: boolean; doiStatus: (typeof journalArticles.$inferSelect)["doiStatus"] }> {
  assertSection(actor, "journal", "write");
  const after = readPageRange(to.firstPage, to.lastPage);
  if (!UUID_RE.test(articleId)) throw new ServiceError("not_found", NO_ARTICLE);
  const done = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ title: journalArticles.title, firstPage: journalArticles.firstPage, lastPage: journalArticles.lastPage, doi: journalArticles.doi, doiStatus: journalArticles.doiStatus })
      .from(journalArticles)
      .where(eq(journalArticles.id, articleId))
      .for("update");
    if (!row) throw new ServiceError("not_found", NO_ARTICLE);
    const before = { firstPage: row.firstPage, lastPage: row.lastPage };
    if (opts.expected && !sameRange(before, opts.expected)) throw new ServiceError("invalid", "The page numbers have changed since.");
    if (sameRange(before, after)) return { title: row.title, before, changed: false, doiStatus: row.doiStatus };
    const deposited = row.doi !== null && (row.doiStatus === "registered" || row.doiStatus === "submitted");
    const doiStatus = deposited ? ("stale" as const) : row.doiStatus;
    await tx.update(journalArticles).set({ ...after, doiStatus }).where(eq(journalArticles.id, articleId));
    return { title: row.title, before, changed: true, doiStatus };
  });
  if (done.changed) {
    await recordAudit({
      actor,
      action: "journal.article.pages_changed",
      subjectLabel: done.title,
      detail: { articleId, from: rangeWords(done.before), to: rangeWords(after) },
    });
  }
  return { before: done.before, after, changed: done.changed, doiStatus: done.doiStatus };
}

const rangeWords = (r: PageRange): string => (r.firstPage === null ? "none" : `${r.firstPage}-${r.lastPage ?? "?"}`);

export type ArticlePdfPlan = {
  /** The file is the one the article has already. */
  same: boolean;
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
    .select({ title: journalArticles.title, firstPage: journalArticles.firstPage, lastPage: journalArticles.lastPage })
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
    if (!opts.reviewed) pages = (await extractPdfText(bytes.slice())).pages;
  } catch {
    throw new ServiceError("invalid", "That file could not be opened as a PDF.");
  }
  if (pageCount < 1) throw new ServiceError("invalid", "That PDF has no pages.");

  const expectedPages = article.firstPage !== null && article.lastPage !== null && article.lastPage >= article.firstPage ? article.lastPage - article.firstPage + 1 : null;
  const checks = opts.reviewed ? [] : checkReplacementPdf(pages, { title: article.title, expectedPages });
  return { same, pageCount, sizes, checks, refusals: refusals(checks) };
}

/**
 * Replace the article's PDF and nothing else. The one it had is kept first, as
 * an earlier version with the reason; if it can't be, nothing is written.
 */
export async function replaceArticlePdf(
  actor: Actor,
  articleId: string,
  bytes: Uint8Array,
  opts: { reason: string; provenance: GalleyProvenance; reviewed?: boolean },
): Promise<ArticlePdfPlan & { revisionId: string }> {
  const plan = await articlePdfPlan(actor, articleId, bytes, opts);
  if (plan.same) throw new ServiceError("invalid", "That is the PDF the article has already.");
  if (plan.refusals.length) throw new ServiceError("invalid", plan.refusals.map((r) => r.message).join(" "));
  const reason = opts.reason.trim();
  if (!reason) throw new ServiceError("invalid", "Say why the PDF is being replaced.");
  const revisionId = await supersedeArticle(actor, articleId, { reason, changing: ["pdf"], action: "journal.article.pdf_replaced" });
  const res = await uploadGalley(actor, articleId, "pdf", bytes, opts.provenance);
  if (!res.ok) throw new ServiceError("invalid", "The PDF could not be stored, so the article keeps the one it had.");
  return { ...plan, revisionId };
}
