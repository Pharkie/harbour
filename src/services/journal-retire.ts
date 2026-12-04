// Retire the joint book reviews' extra items: each printed
// review of two or more books becomes ONE item, the first in print, and the
// other 20 are deleted. The list is lib/joint-reviews.ts; the box command is
// scripts/ops/retire-joint-reviews.ts. One transaction for the whole run, so a
// dry run makes every change, checks it, and rolls it back.
import { and, eq, gt, inArray, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { articleGalleys, articleRevisions, contributions, journalArticles, journalIssues } from "../db/schema/index.js";
import { applyCorrections, bodyRefusals, cutRefusals, JOINT_REVIEWS, trimRunOn, type JointReview } from "../lib/joint-reviews.js";
import { recordAuditIn, resolveActor } from "./audit.js";
import { assertSection, type Actor } from "./authz.js";

export type RetireGroupReport = {
  issue: string;
  kept: { id: string; doi: string; titleBefore: string; titleAfter: string };
  retired: { id: string; doi: string; slug: string }[];
  pagesBefore: string;
  pagesAfter: string;
  /** Characters cut from a body that ran on into the next item, with where the cut starts. */
  runOnCut: { chars: number; from: string; nextDoi: string | null } | null;
  /** Wording corrected to print (the group's `corrections`), all of which must apply. */
  printCorrections: number;
  bodyEndsWith: string;
  usageMoved: { pageViews: number; fulltextViews: number; downloads: number; importedPageViews: number; importedDownloads: number };
  relatedRepointed: number;
  /** Retired book titles a search of the archive does NOT find the kept review by. */
  searchMisses: string[];
};

export type RetireReport = {
  groups: RetireGroupReport[];
  alreadyRetired: string[];
  refused: string[];
  committed: boolean;
  /** Storage keys of the retired items' galleys: left in storage, so a restore needs only the rows. */
  galleyKeys: string[];
};

type Row = {
  id: string;
  doi: string | null;
  sourceRef: string | null;
  slug: string;
  issueId: string | null;
  issueLabel: string | null;
  firstPage: number | null;
  lastPage: number | null;
  tocPosition: number | null;
  title: string;
  bodyHtml: string | null;
  access: string;
};

class DryRun extends Error {}

const strip = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

/**
 * Check every group, make the changes, and commit them only when `commit` is
 * set and nothing was refused. Refusals (any one stops the whole run):
 *   · a row is missing, or its source_ref, slug or issue differs from the list;
 *   · the group's rows are not in one issue, or their pages differ from the
 *     list's printed range (34.1's kept 197 is the one listed correction);
 *   · an item is paywalled or was bought;
 *   · the run-on cut leaves no paragraph, or would remove more than half the body;
 *   · a print correction's `before` is not in the kept body exactly once;
 *   · the kept body, after the cut and the corrections, has no paragraph,
 *     still holds a paragraph of the next item, or holds one paragraph twice.
 * A group whose retired items are already gone and whose kept item carries the
 * new title is reported as already retired, so a re-run changes nothing.
 */
export async function retireJointReviews(
  actor: Actor,
  opts: { commit: boolean; reason: string; groups?: readonly JointReview[] },
): Promise<RetireReport> {
  assertSection(actor, "journal", "write");
  const list = opts.groups ?? JOINT_REVIEWS;
  const report: RetireReport = { groups: [], alreadyRetired: [], refused: [], committed: false, galleyKeys: [] };
  const { actorLabel } = await resolveActor(actor);
  try {
    await db.transaction(async (tx) => {
      for (const g of list) {
        const dois = [g.kept.doi, ...g.retired.map((r) => r.doi)];
        const rows: Row[] = await tx
          .select({
            id: journalArticles.id,
            doi: journalArticles.doi,
            sourceRef: journalArticles.sourceRef,
            slug: journalArticles.slug,
            issueId: journalArticles.issueId,
            issueLabel: sql<string | null>`${journalIssues.volume} || '.' || ${journalIssues.number}`,
            firstPage: journalArticles.firstPage,
            lastPage: journalArticles.lastPage,
            tocPosition: journalArticles.tocPosition,
            title: journalArticles.title,
            bodyHtml: journalArticles.bodyHtml,
            access: journalArticles.access,
          })
          .from(journalArticles)
          .leftJoin(journalIssues, eq(journalIssues.id, journalArticles.issueId))
          .where(inArray(journalArticles.doi, dois));
        const byDoi = new Map(rows.map((r) => [r.doi, r]));
        const kept = byDoi.get(g.kept.doi);
        const label = `${g.issue} ${g.kept.doi}`;
        if (kept && kept.title === g.title && g.retired.every((r) => !byDoi.has(r.doi))) {
          report.alreadyRetired.push(label);
          continue;
        }

        const why: string[] = [];
        for (const item of [g.kept, ...g.retired]) {
          const r = byDoi.get(item.doi);
          if (!r) {
            why.push(`${item.doi} is not in Harbour`);
            continue;
          }
          if (r.sourceRef !== `ojs:sub:${item.ojsId}`) why.push(`${item.doi} has source_ref ${r.sourceRef}, the list says ojs:sub:${item.ojsId}`);
          if (r.slug !== item.slug) why.push(`${item.doi} has slug ${r.slug}, the list says ${item.slug}`);
          if (r.issueLabel !== g.issue) why.push(`${item.doi} is in issue ${r.issueLabel}, the list says ${g.issue}`);
          if (r.issueId !== kept?.issueId) why.push(`${item.doi} is not in the kept item's issue`);
          if (r.access !== "open") why.push(`${item.doi} is ${r.access}, not open`);
          const lastOk = r.lastPage === g.pages[1] || (item === g.kept && g.keptLastPageWas !== undefined && r.lastPage === g.keptLastPageWas);
          if (r.firstPage !== g.pages[0] || !lastOk) why.push(`${item.doi} is pp ${r.firstPage}-${r.lastPage}, the list says ${g.pages[0]}-${g.pages[1]}`);
        }
        const ids = rows.map((r) => r.id);
        const [bought] = ids.length === 0 ? [] : await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(contributions)
          .where(and(eq(contributions.type, "article_purchase"), sql`${contributions.metadata}->>'articleId' in ${textList(ids)}`));
        if ((bought?.n ?? 0) > 0) why.push(`an item in the group was bought`);
        if (!kept || why.length > 0) {
          report.refused.push(...why.map((w) => `${label}: ${w}`));
          continue;
        }
        const retired = g.retired.map((r) => byDoi.get(r.doi)!);
        const retiredIds = retired.map((r) => r.id);

        // The item printed after the group, for the run-on cut.
        const lastPos = Math.max(...rows.map((r) => r.tocPosition ?? -1));
        const [next] = kept.issueId
          ? await tx
              .select({ doi: journalArticles.doi, title: journalArticles.title, bodyHtml: journalArticles.bodyHtml })
              .from(journalArticles)
              .where(and(eq(journalArticles.issueId, kept.issueId), gt(journalArticles.tocPosition, lastPos)))
              .orderBy(journalArticles.tocPosition)
              .limit(1)
          : [];
        const nextItem = next ? { doi: next.doi, title: next.title, bodyHtml: next.bodyHtml ?? "" } : null;
        const before = kept.bodyHtml ?? "";
        const cut = trimRunOn(before, nextItem);
        const fixed = applyCorrections(cut.body, g.corrections);
        const bodyWhy = [...cutRefusals(before, cut), ...fixed.refused, ...bodyRefusals(fixed.body, nextItem)];
        if (bodyWhy.length > 0) {
          report.refused.push(...bodyWhy.map((w) => `${label}: the kept body ${w}`));
          continue;
        }

        // The kept item's earlier title and body, as an earlier version (its galleys are not touched).
        await tx.insert(articleRevisions).values({
          articleId: kept.id,
          title: kept.title,
          bodyHtml: kept.bodyHtml,
          galleys: [],
          reason: opts.reason,
          supersededByLabel: actorLabel,
        });
        await tx
          .update(journalArticles)
          .set({
            title: g.title,
            reviewedWorkTitle: g.reviewedWork.title,
            reviewedWorkAuthors: g.reviewedWork.authors,
            reviewedWorkPublisher: g.reviewedWork.publisher,
            reviewedWorkYear: g.reviewedWork.year,
            firstPage: g.pages[0],
            lastPage: g.pages[1],
            ...(fixed.body !== before ? { bodyHtml: fixed.body } : {}),
          })
          .where(eq(journalArticles.id, kept.id));

        // Readership: every counter of the retired items' days, added to the kept item's.
        const usage = await tx.execute<{ pv: number; fv: number; dl: number; ipv: number; idl: number }>(sql`
          select coalesce(sum(page_views),0)::int pv, coalesce(sum(fulltext_views),0)::int fv, coalesce(sum(downloads),0)::int dl,
                 coalesce(sum(imported_page_views),0)::int ipv, coalesce(sum(imported_downloads),0)::int idl
          from article_usage_daily where article_id in ${inList(retiredIds)}`);
        await tx.execute(sql`
          insert into article_usage_daily (article_id, day, page_views, fulltext_views, downloads, imported_page_views, imported_downloads)
          select ${kept.id}::uuid, day, sum(page_views), sum(fulltext_views), sum(downloads), sum(imported_page_views), sum(imported_downloads)
          from article_usage_daily where article_id in ${inList(retiredIds)} group by day
          on conflict (article_id, day) do update set
            page_views = article_usage_daily.page_views + excluded.page_views,
            fulltext_views = article_usage_daily.fulltext_views + excluded.fulltext_views,
            downloads = article_usage_daily.downloads + excluded.downloads,
            imported_page_views = article_usage_daily.imported_page_views + excluded.imported_page_views,
            imported_downloads = article_usage_daily.imported_downloads + excluded.imported_downloads`);

        // Other articles' "related" links to a retired item point at the kept one
        // instead; a link the article already has to the kept item, or the kept
        // item's own link, goes with the retired row.
        let repointed = 0;
        for (const rid of retiredIds) {
          const moved = await tx.execute(sql`
            update related_articles r set related_id = ${kept.id}::uuid
            where r.related_id = ${rid}::uuid and r.article_id <> ${kept.id}::uuid and r.article_id not in ${inList(retiredIds)}
              and not exists (select 1 from related_articles x where x.article_id = r.article_id and x.related_id = ${kept.id}::uuid)
            returning 1`);
          repointed += moved.length;
        }

        const keys = await tx.select({ key: articleGalleys.fileKey }).from(articleGalleys).where(inArray(articleGalleys.articleId, retiredIds));
        report.galleyKeys.push(...keys.map((k) => k.key));
        await tx.delete(journalArticles).where(inArray(journalArticles.id, retiredIds));

        await recordAuditIn(tx, {
          actor,
          action: "journal.article_changed",
          subjectLabel: g.title,
          detail: { articleId: kept.id, reason: opts.reason, retiredDois: retired.map((r) => r.doi), runOnCut: cut.removed?.length ?? 0, printCorrections: fixed.applied },
        });
        for (const r of retired) {
          await recordAuditIn(tx, {
            actor,
            action: "journal.article_deleted",
            subjectLabel: r.title,
            detail: { doi: r.doi, slug: r.slug, keptArticleId: kept.id, keptDoi: kept.doi, reason: opts.reason },
          });
        }

        // Every retired book title, searched in the archive, finds the kept review.
        const searchMisses: string[] = [];
        for (const item of g.retired) {
          const [hit] = await tx
            .select({ id: journalArticles.id })
            .from(journalArticles)
            .where(and(eq(journalArticles.id, kept.id), sql`${journalArticles.searchTsv} @@ websearch_to_tsquery('english', ${item.book})`));
          if (!hit) searchMisses.push(item.book);
        }
        if (searchMisses.length > 0) report.refused.push(`${label}: a search for ${searchMisses.map((t) => `"${t}"`).join(", ")} does not find the kept review`);

        const u = usage[0] ?? { pv: 0, fv: 0, dl: 0, ipv: 0, idl: 0 };
        report.groups.push({
          issue: g.issue,
          kept: { id: kept.id, doi: g.kept.doi, titleBefore: kept.title, titleAfter: g.title },
          retired: retired.map((r) => ({ id: r.id, doi: r.doi!, slug: r.slug })),
          pagesBefore: `${kept.firstPage}-${kept.lastPage}`,
          pagesAfter: `${g.pages[0]}-${g.pages[1]}`,
          runOnCut: cut.removed !== null ? { chars: cut.removed.length, from: strip(cut.removed).slice(0, 80), nextDoi: nextItem?.doi ?? null } : null,
          printCorrections: fixed.applied,
          bodyEndsWith: strip(fixed.body).slice(-80),
          usageMoved: { pageViews: u.pv, fulltextViews: u.fv, downloads: u.dl, importedPageViews: u.ipv, importedDownloads: u.idl },
          relatedRepointed: repointed,
          searchMisses,
        });
      }
      if (!opts.commit || report.refused.length > 0) throw new DryRun();
    });
    report.committed = true;
  } catch (e) {
    if (!(e instanceof DryRun)) throw e;
  }
  return report;
}

/** `(a, b, c)` for an `in` list of text values. */
function textList(values: string[]) {
  return sql`(${sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  )})`;
}

/** `(a, b, c)` for an `in` list of uuids. */
function inList(ids: string[]) {
  return sql`(${sql.join(
    ids.map((i) => sql`${i}::uuid`),
    sql`, `,
  )})`;
}
