import { eq, sql } from "drizzle-orm";
import { db, type DbOrTx } from "../db/client.js";
import { articleAuthors, journalAuthors } from "../db/schema/index.js";

/**
 * The name a byline shows: the name the article was printed under when one is
 * recorded, else the author's current name. Every byline, citation, export and
 * Crossref deposit reads this, never `journal_authors.name` on its own. Use it
 * in a query that joins `article_authors` to `journal_authors`.
 */
export const bylineName = sql<string>`coalesce(${articleAuthors.printedName}, ${journalAuthors.name})`;

/** A printed name as stored: trimmed, and null when empty. */
export function normalisePrintedName(name: unknown): string | null {
  const t = typeof name === "string" ? name.trim() : "";
  return t ? t : null;
}

/**
 * Replace an article's byline with `authorIds`, in that order. A printed name
 * already on a byline that stays is kept, unless `printedNames` names that
 * author (null or "" clears it), so a re-import or a reorder never drops one.
 */
export async function replaceByline(
  q: DbOrTx,
  articleId: string,
  authorIds: string[],
  printedNames?: Record<string, string | null>,
): Promise<void> {
  const existing = await q
    .select({ authorId: articleAuthors.authorId, printedName: articleAuthors.printedName })
    .from(articleAuthors)
    .where(eq(articleAuthors.articleId, articleId));
  const kept = new Map(existing.map((r) => [r.authorId, r.printedName]));
  await q.delete(articleAuthors).where(eq(articleAuthors.articleId, articleId));
  const ids = [...new Set(authorIds)].filter(Boolean);
  if (ids.length === 0) return;
  await q
    .insert(articleAuthors)
    .values(
      ids.map((authorId, position) => ({
        articleId,
        authorId,
        position,
        printedName:
          printedNames && typeof printedNames === "object" && Object.hasOwn(printedNames, authorId) ? normalisePrintedName(printedNames[authorId]) : (kept.get(authorId) ?? null),
      })),
    )
    .onConflictDoNothing();
}

/** The names an author's bylines were printed under, other than their current
 *  name, alphabetically: "Also published as …" on the author pages. */
export async function otherPrintedNames(authorId: string, q: DbOrTx = db): Promise<string[]> {
  const rows = await q
    .selectDistinct({ name: articleAuthors.printedName })
    .from(articleAuthors)
    .innerJoin(journalAuthors, eq(journalAuthors.id, articleAuthors.authorId))
    .where(sql`${articleAuthors.authorId} = ${authorId} and ${articleAuthors.printedName} is not null and ${articleAuthors.printedName} <> ${journalAuthors.name}`);
  return rows.map((r) => r.name!).sort((a, b) => a.localeCompare(b));
}
