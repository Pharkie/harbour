import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { archiveReviews, articleAuthors, articleGalleys, journalArticles, journalAuthors, journalIssues, journalSections, members } from "../db/schema/index.js";
import { bylineName } from "./article-byline.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { issueName } from "../lib/issue-name.js";
import { articleIsPublic, hasReadAccess, UUID_RE } from "./journal.js";
import { nameOf } from "../lib/member-name.js";
import { readReferences } from "./journal-citation-fields.js";

// Archive Checker — the member-facing QA tool ported from the OJS
// archive-checker plugin (see docs/archive-checker.md). Volunteers compare each
// archive article's original PDF against the converted HTML and approve or
// report problems; staff work the problem queue. Review history is an audit
// trail; an article's effective status is its *latest* review, and an approval
// goes stale when bodyHtml changes after it (content_hash vs body_hash).

export type ReviewDecision = "approved" | "needs_fix" | "recheck" | "deferred";
export type CheckerStatus = "approved" | "reported" | "unchecked";

/** Effective status from the latest review. recheck = back in the unchecked
 *  queue; a stale approval also falls back to unchecked (re-review needed). */
export const statusOf = (decision: ReviewDecision | null, stale: boolean): CheckerStatus => {
  if (!decision || decision === "recheck") return "unchecked";
  if (decision === "approved") return stale ? "unchecked" : "approved";
  return "reported"; // needs_fix / deferred
};

/** A latest-review approval is stale when the body changed since it was made —
 *  including a body appearing on (or vanishing from) a PDF-only article: hash
 *  null↔non-null is a content change; only null→null (still no body) is not. */
export const isStale = (decision: ReviewDecision | null, reviewHash: string | null, bodyHash: string | null): boolean =>
  decision === "approved" && (reviewHash ?? null) !== (bodyHash ?? null);

/** The checker is for people with full archive read access (it shows paywalled
 *  bodies side-by-side with PDFs): staff or active members. */
export async function canUseChecker(actor: Actor): Promise<boolean> {
  return hasReadAccess(actor, null, null);
}

async function assertChecker(actor: Actor): Promise<void> {
  if (!actor?.id || !(await canUseChecker(actor))) {
    throw new ServiceError("forbidden", "The Archive Checker is for active members");
  }
}

// Newest review first. Imported reviews can share a created_at second; the OJS
// review id (the numeric tail of source_ref) is the authoritative tiebreak.
// Shared by latestReviews() and the detail history so "latest" never diverges.
const reviewRecency = () => [
  desc(archiveReviews.createdAt),
  desc(sql`COALESCE(NULLIF(split_part(${archiveReviews.sourceRef}, ':', 3), ''), '0')::bigint`),
  desc(archiveReviews.id),
];

// ── List ─────────────────────────────────────────────────────────────────

export type CheckerArticle = {
  id: string;
  slug: string;
  title: string;
  byline: string;
  issueId: string | null;
  /** e.g. "EA 36(2)" */
  issueLabel: string;
  section: string | null;
  status: CheckerStatus;
  /** Latest review is an approval made against an older body (invalidated). */
  stale: boolean;
  /** The signed-in account has reviewed this article (any decision). */
  reviewedByMe: boolean;
  lastReviewer: string | null;
  lastReviewedAt: string | null;
  hasPdf: boolean;
  hasBody: boolean;
};

/** Latest review per article, as a joinable subquery. */
const latestReviews = () =>
  db
    .selectDistinctOn([archiveReviews.articleId], {
      articleId: archiveReviews.articleId,
      decision: archiveReviews.decision,
      comment: archiveReviews.comment,
      contentHash: archiveReviews.contentHash,
      reviewerName: archiveReviews.reviewerName,
      createdAt: archiveReviews.createdAt,
    })
    .from(archiveReviews)
    .orderBy(asc(archiveReviews.articleId), ...reviewRecency())
    .as("latest_reviews");

/** Worklist rows, no authz (callers gate). Filtering/search is client-side
 *  (the volunteer pages through the whole archive), so this is one round-trip;
 *  the row, galley and byline queries are independent and run in parallel. */
async function loadWorklist(actorId: string | undefined): Promise<CheckerArticle[]> {
  const latest = latestReviews();
  const reviewedByMe = actorId
    ? sql<boolean>`EXISTS (SELECT 1 FROM ${archiveReviews} ar WHERE ar.article_id = ${journalArticles.id} AND ar.reviewer_id = ${actorId})`
    : sql<boolean>`false`;
  const [rows, pdfGalleys, names] = await Promise.all([
    db
      .select({
        id: journalArticles.id,
        slug: journalArticles.slug,
        title: journalArticles.title,
        issueId: journalArticles.issueId,
        volume: journalIssues.volume,
        number: journalIssues.number,
        section: journalSections.title,
        bodyHash: journalArticles.bodyHash,
        decision: latest.decision,
        contentHash: latest.contentHash,
        reviewerName: latest.reviewerName,
        reviewedAt: latest.createdAt,
        reviewedByMe,
        hasBody: sql<boolean>`${journalArticles.bodyHtml} IS NOT NULL`,
      })
      .from(journalArticles)
      .leftJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
      .leftJoin(journalSections, eq(journalSections.id, journalArticles.sectionId))
      .leftJoin(latest, eq(latest.articleId, journalArticles.id))
      .where(articleIsPublic())
      .orderBy(desc(journalIssues.publishedAt), asc(journalSections.position), asc(journalArticles.title)),
    db.select({ articleId: articleGalleys.articleId }).from(articleGalleys).where(eq(articleGalleys.format, "pdf")),
    db
      .select({ articleId: articleAuthors.articleId, name: bylineName })
      .from(articleAuthors)
      .innerJoin(journalAuthors, eq(journalAuthors.id, articleAuthors.authorId))
      .orderBy(asc(articleAuthors.articleId), asc(articleAuthors.position)),
  ]);

  const hasPdf = new Set(pdfGalleys.map((g) => g.articleId));
  // Raw full names, not the APA byline (authorList): the checker compares
  // against the PDF's own byline, so it shows names as printed.
  const byArticle = new Map<string, string[]>();
  for (const n of names) (byArticle.get(n.articleId) ?? byArticle.set(n.articleId, []).get(n.articleId)!).push(n.name);

  return rows.map((r) => {
    const stale = isStale(r.decision, r.contentHash, r.bodyHash);
    return {
      id: r.id,
      slug: r.slug,
      title: r.title,
      byline: (byArticle.get(r.id) ?? []).join(", "),
      issueId: r.issueId,
      issueLabel: issueName(r),
      section: r.section,
      status: statusOf(r.decision, stale),
      stale,
      reviewedByMe: r.reviewedByMe,
      lastReviewer: r.reviewerName,
      lastReviewedAt: r.reviewedAt ? r.reviewedAt.toISOString() : null,
      hasPdf: hasPdf.has(r.id),
      hasBody: r.hasBody,
    };
  });
}

/** Every published article with its review state. Active members + staff. */
export async function listForChecker(actor: Actor): Promise<CheckerArticle[]> {
  await assertChecker(actor);
  return loadWorklist(actor?.id);
}

// ── Detail ───────────────────────────────────────────────────────────────

export type CheckerReview = {
  id: string;
  reviewerName: string;
  decision: ReviewDecision;
  comment: string | null;
  createdAt: string;
  /** This review's hash no longer matches the current body (content changed since). */
  stale: boolean;
};

export type EndMatterCounts = { notes: number; bios: number; provenance: number };

export type CheckerArticleDetail = {
  id: string;
  slug: string;
  title: string;
  subtitle: string | null;
  byline: string;
  abstract: string | null;
  doi: string | null;
  issueLabel: string;
  issueTitle: string | null;
  section: string | null;
  publishedAt: string | null;
  bodyHtml: string | null;
  endMatter: EndMatterCounts;
  references: { text: string; html: string; doi: string | null }[];
  pdfGalleyId: string | null;
  status: CheckerStatus;
  stale: boolean;
  reviews: CheckerReview[];
};

/** Pipeline-extracted end-matter, counted from the galley markup the same way
 *  the OJS plugin did: items inside the jats-* wrapper divs (notes are <li>,
 *  bios and provenance are <p> paragraphs). Exported for unit tests. */
export function endMatterCounts(bodyHtml: string | null): EndMatterCounts {
  const countIn = (cls: string, item: RegExp): number => {
    if (!bodyHtml) return 0;
    // Wrapper div runs to its closing tag; galley markup doesn't nest divs
    // inside these blocks, so a lazy match to </div> is safe.
    const block = bodyHtml.match(new RegExp(`<div[^>]*class="[^"]*${cls}[^"]*"[\\s\\S]*?</div>`, "g"));
    if (!block) return 0;
    let n = 0;
    for (const b of block) n += b.match(item)?.length ?? 0;
    return n;
  };
  return {
    notes: countIn("jats-notes", /<li[\s>]/g),
    bios: countIn("jats-bios", /<p[\s>]/g),
    provenance: countIn("jats-provenance", /<p[\s>]/g),
  };
}

/** Everything the review screen needs for one article. Active members + staff.
 *  Published articles only (drafts are staff territory, same as the reader). */
export async function getCheckerArticle(actor: Actor, id: string): Promise<CheckerArticleDetail | null> {
  await assertChecker(actor);
  if (!UUID_RE.test(id)) return null;
  const [a] = await db
    .select({
      id: journalArticles.id,
      slug: journalArticles.slug,
      title: journalArticles.title,
      subtitle: journalArticles.subtitle,
      abstract: journalArticles.abstract,
      doi: journalArticles.doi,
      bodyHtml: journalArticles.bodyHtml,
      bodyHash: journalArticles.bodyHash,
      publishedAt: journalArticles.publishedAt,
      volume: journalIssues.volume,
      number: journalIssues.number,
      issueTitle: journalIssues.title,
      section: journalSections.title,
    })
    .from(journalArticles)
    .leftJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
    .leftJoin(journalSections, eq(journalSections.id, journalArticles.sectionId))
    .where(and(eq(journalArticles.id, id), articleIsPublic()))
    .limit(1);
  if (!a) return null;

  const [authors, refs, galleys, reviewRows] = await Promise.all([
    db
      .select({ name: bylineName })
      .from(articleAuthors)
      .innerJoin(journalAuthors, eq(journalAuthors.id, articleAuthors.authorId))
      .where(eq(articleAuthors.articleId, id))
      .orderBy(asc(articleAuthors.position)),
    readReferences(db, id),
    db
      .select({ id: articleGalleys.id })
      .from(articleGalleys)
      .where(and(eq(articleGalleys.articleId, id), eq(articleGalleys.format, "pdf")))
      .limit(1),
    db
      .select({
        id: archiveReviews.id,
        reviewerName: archiveReviews.reviewerName,
        decision: archiveReviews.decision,
        comment: archiveReviews.comment,
        contentHash: archiveReviews.contentHash,
        createdAt: archiveReviews.createdAt,
      })
      .from(archiveReviews)
      .where(eq(archiveReviews.articleId, id))
      .orderBy(...reviewRecency()),
  ]);

  const reviews: CheckerReview[] = reviewRows.map((r) => ({
    id: r.id,
    reviewerName: r.reviewerName,
    decision: r.decision,
    comment: r.comment,
    createdAt: r.createdAt.toISOString(),
    stale: r.contentHash != null && r.contentHash !== a.bodyHash,
  }));
  const latest = reviewRows[0] ?? null;
  const stale = isStale(latest?.decision ?? null, latest?.contentHash ?? null, a.bodyHash);

  return {
    id: a.id,
    slug: a.slug,
    title: a.title,
    subtitle: a.subtitle,
    byline: authors.map((x) => x.name).join(", "),
    abstract: a.abstract,
    doi: a.doi,
    issueLabel: issueName(a),
    issueTitle: a.issueTitle,
    section: a.section,
    publishedAt: a.publishedAt ? a.publishedAt.toISOString().slice(0, 10) : null,
    bodyHtml: a.bodyHtml,
    endMatter: endMatterCounts(a.bodyHtml),
    references: refs.map((r) => ({ text: r.text, html: r.html, doi: r.doi })),
    pdfGalleyId: galleys[0]?.id ?? null,
    status: statusOf(latest?.decision ?? null, stale),
    stale,
    reviews,
  };
}

// ── Submit ───────────────────────────────────────────────────────────────

export const MAX_COMMENT = 5000;

export type SubmittedReview = CheckerReview & {
  /** The article's new effective status (this review is now the latest). */
  status: CheckerStatus;
};

/** Record a review decision. Members approve / report (needs_fix); the staff
 *  states recheck (pipeline re-run, back in the queue) and deferred (parked)
 *  are admin-only. The current body hash is snapshotted so a later content
 *  change invalidates the approval. */
export async function submitReview(actor: Actor, articleId: string, decision: ReviewDecision, comment: string | null): Promise<SubmittedReview> {
  await assertChecker(actor);
  if (decision === "recheck" || decision === "deferred") assertSection(actor, "journal", "write");
  const trimmed = comment?.trim() || null;
  if (decision === "needs_fix" && !trimmed) throw new ServiceError("invalid", "Say what needs fixing");
  if (trimmed && trimmed.length > MAX_COMMENT) throw new ServiceError("invalid", `Comment is over ${MAX_COMMENT} characters`);
  if (!UUID_RE.test(articleId)) throw new ServiceError("not_found", "No such article");

  const [[article], [me]] = await Promise.all([
    db
      .select({ id: journalArticles.id, bodyHash: journalArticles.bodyHash })
      .from(journalArticles)
      .where(and(eq(journalArticles.id, articleId), articleIsPublic()))
      .limit(1),
    db
      .select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName })
      .from(members)
      .where(eq(members.id, actor!.id!))
      .limit(1),
  ]);
  if (!article) throw new ServiceError("not_found", "No such article");
  const reviewerName = (me && nameOf(me)) || "Unknown";

  const finalComment = decision === "approved" ? null : trimmed;
  const [row] = await db
    .insert(archiveReviews)
    .values({
      articleId,
      reviewerId: actor!.id!,
      reviewerName,
      decision,
      comment: finalComment,
      contentHash: article.bodyHash,
    })
    .returning({ id: archiveReviews.id, createdAt: archiveReviews.createdAt });
  return {
    id: row!.id,
    reviewerName,
    decision,
    comment: finalComment,
    createdAt: row!.createdAt.toISOString(),
    stale: false,
    status: statusOf(decision, false),
  };
}

// ── The staff problem queue ──────────────────────────────────────────────

export type ProblemReport = {
  articleId: string;
  slug: string;
  title: string;
  issueLabel: string;
  decision: ReviewDecision;
  comment: string | null;
  reviewerName: string;
  reportedAt: string;
};

/** The staff work queue: articles whose latest review is needs_fix or deferred,
 *  newest report first. Surfaced in the admin journal section. */
export async function problemQueue(actor: Actor): Promise<ProblemReport[]> {
  assertSection(actor, "journal", "read");
  const latest = latestReviews();
  const rows = await db
    .select({
      articleId: journalArticles.id,
      slug: journalArticles.slug,
      title: journalArticles.title,
      volume: journalIssues.volume,
      number: journalIssues.number,
      decision: latest.decision,
      comment: latest.comment,
      reviewerName: latest.reviewerName,
      createdAt: latest.createdAt,
    })
    .from(journalArticles)
    .innerJoin(latest, eq(latest.articleId, journalArticles.id))
    .leftJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
    .where(inArray(latest.decision, ["needs_fix", "deferred"]))
    .orderBy(desc(latest.createdAt));
  return rows.map((r) => ({
    articleId: r.articleId,
    slug: r.slug,
    title: r.title,
    issueLabel: issueName(r),
    decision: r.decision,
    comment: r.comment,
    reviewerName: r.reviewerName,
    reportedAt: r.createdAt.toISOString(),
  }));
}
