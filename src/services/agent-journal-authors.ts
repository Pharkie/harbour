import { asc, eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { articleAuthors, journalArticles, journalAuthors } from "../db/schema/index.js";
import { countOf } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import { AUTHOR_ACTIONS } from "../lib/mcp-tools/journal.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";

// AN AUTHOR MERGED OR DELETED THROUGH A KEY (phase 3b, `merge_authors`): the
// author page's Merge (GET and POST /api/journal/authors/[id]/merge) and
// Delete (DELETE /api/journal/authors/[id]), through the same services
// (services/journal-authors.ts). Always held: neither can be undone, as
// `article_authors` keeps no history to split two authors apart again.
//
// 🛑 THE IMPORTER'S IDENTITY GOES WITH THE MERGE. Every key that reached the
// merged-away author (its `name:` or `ojs:author:` key and the aliases a
// rename or an earlier merge left) reaches the survivor from then on, so the
// next import naming that person files the article under the survivor. The
// card names those earlier names, so the owner sees whose articles land where.
// A deleted author's keys go with it: an import naming them makes a new one.
//
// 🛑 A NAME IS ANYBODY'S WORDS: every name and affiliation is quoted, a name
// mixing alphabets is flagged, and each is bound into the snapshot.

type AuthorRow = typeof journalAuthors.$inferSelect;
type Article = { id: string; title: string; publishedAt: Date | null; doi: string | null; doiStatus: string | null };
export type AuthorPlan = { action: "merge"; from: AuthorRow; into: AuthorRow } | { action: "delete"; from: AuthorRow };

async function authorRow(id: unknown): Promise<AuthorRow | null> {
  if (typeof id !== "string" || !UUID_RE.test(id)) return null;
  const [row] = await db.select().from(journalAuthors).where(eq(journalAuthors.id, id)).limit(1);
  return row ?? null;
}

async function articlesOf(authorId: string): Promise<Article[]> {
  return db
    .select({ id: journalArticles.id, title: journalArticles.title, publishedAt: journalArticles.publishedAt, doi: journalArticles.doi, doiStatus: journalArticles.doiStatus })
    .from(articleAuthors)
    .innerJoin(journalArticles, eq(journalArticles.id, articleAuthors.articleId))
    .where(eq(articleAuthors.authorId, authorId))
    .orderBy(asc(journalArticles.title));
}

/**
 * May `actor` merge this author into another, or delete them, as the author
 * page? Journal at Edit, as the screen; two different authors in Harbour to
 * merge (`planAuthorMerge`'s own refusals); and, to delete, an author on no
 * byline, as `deleteAuthor` refuses one with articles: those are merged.
 */
export async function assertAuthorMerge(actor: Actor, body: Record<string, unknown>): Promise<AuthorPlan> {
  assertSection(actor, "journal", "write");
  const action = body.action;
  if (!(AUTHOR_ACTIONS as readonly unknown[]).includes(action)) throw new ServiceError("invalid", `Say what to do: ${AUTHOR_ACTIONS.join(" or ")}.`);
  const from = await authorRow(body.author_id);
  if (!from) throw new ServiceError("not_found", "No author with that author_id in Harbour: journal_authors lists them.");
  if (action === "delete") {
    const n = (await articlesOf(from.id)).length;
    if (n > 0) throw new ServiceError("invalid", `This author is on ${countOf(n, "article")}. Merge them into another author instead (action merge).`);
    if (body.into_author_id !== undefined) throw new ServiceError("invalid", "Deleting names no other author: leave into_author_id out.");
    if (body.keep_printed_names !== undefined) throw new ServiceError("invalid", "Deleting moves no article: leave keep_printed_names out.");
    return { action, from };
  }
  if (body.into_author_id === body.author_id) throw new ServiceError("invalid", "Choose two different authors to merge.");
  const into = await authorRow(body.into_author_id);
  if (!into) throw new ServiceError("not_found", "No author with that into_author_id in Harbour: journal_authors lists them.");
  return { action: "merge", from, into };
}

/** Do it, as the owner allowed: the author page's own services, which file
 *  "Merged two journal authors" or "Deleted a journal author" via the key. */
export async function mergeAuthorsForKey(actor: Actor, body: Record<string, unknown>): Promise<{ action: "merge" | "delete"; author_id: string; into_author_id: string | null; moved: number }> {
  const plan = await assertAuthorMerge(actor, body);
  const authors = await import("./journal-authors.js");
  if (plan.action === "delete") {
    await authors.deleteAuthor(actor, plan.from.id);
    return { action: "delete", author_id: plan.from.id, into_author_id: null, moved: 0 };
  }
  const done = await authors.mergeAuthors(actor, plan.from.id, plan.into.id, { keepPrintedNames: body.keep_printed_names === true });
  return { action: "merge", author_id: plan.from.id, into_author_id: plan.into.id, moved: done.movedArticles };
}
