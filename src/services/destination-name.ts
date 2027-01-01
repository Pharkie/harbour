import { and, eq, lte } from "drizzle-orm";

import { db } from "../db/client.js";
import { events, journalArticles, journalIssues } from "../db/schema/index.js";
import { articleIsPublic } from "./journal.js";
import { getPublishedPage } from "./site-pages.js";

/**
 * WHAT IS THE PAGE AT THIS PATH CALLED? — for the one place that has to say
 * where it is about to send somebody.
 *
 * The completion page ends a walk the funnel started, and the member was going
 * somewhere when it intercepted them (lib/required-actions.ts). Its plain link
 * names the destination: "Continue to The Nine-Night Flood Experience" hands the
 * member back the thing they asked for; "Continue" alone makes them press it to
 * find out what it was.
 *
 * 🛑 IT NAMES ONLY WHAT THE DATABASE CAN NAME, AND ANSWERS null FOR EVERYTHING
 * ELSE. Four shapes have a real title stored against them — a journal article, a
 * journal issue, an event, an editable page — and each of the four is read
 * through the same published gate the public page reads, so this can never name
 * a draft or a page the member would then be refused.
 *
 * There is deliberately NO hand-kept map of labels for the code routes beside
 * them. Every entry in one would be a name invented here and maintained here,
 * and a destination named wrongly is worse than one not named at all. A path
 * this cannot name simply draws no link, and the three "where next" cards on
 * that page already cover the journal, the events and the member's own account.
 *
 * 🛑 THE QUERY STRING COMES OFF BEFORE LOOKING UP, AND ONLY BEFORE LOOKING UP —
 * the same trap `resolveInternal` in services/content-links.ts documents, where
 * testing the whole string asked whether a route called "contact?topic=…"
 * existed. The caller keeps the full path for the href; only the lookup is
 * trimmed.
 */
export async function destinationName(path: string): Promise<string | null> {
  // Callers hand this `safeNextPath`'s output, so it is already same-origin and
  // root-relative. Parsing it again costs nothing and means a caller that
  // forgets cannot turn a stray "?" into a slug.
  const pathname = path.split(/[?#]/)[0] ?? "";
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length === 0) return null;

  // A journal issue before a journal article: "/journal/issues/<slug>" would
  // otherwise be looked up as an article whose slug is "issues".
  if (segments[0] === "journal" && segments[1] === "issues" && segments.length === 3) {
    const [row] = await db
      .select({ title: journalIssues.title })
      .from(journalIssues)
      .where(and(eq(journalIssues.slug, segments[2]!), lte(journalIssues.publishedAt, new Date())))
      .limit(1);
    return row?.title ?? null;
  }

  // 🛑 AN ARTICLE, OR ONE OF THE JOURNAL'S OWN PAGES. `/journal/<one part>`
  // is shared (lib/site-routes.ts, SHARED_PREFIXES): the article route serves
  // the page when no article holds the slug, so this falls through to the page
  // lookup the same way, and a member sent back to /journal/about gets a named
  // link.
  if (segments[0] === "journal" && segments.length === 2) {
    const [row] = await db
      .select({ title: journalArticles.title })
      .from(journalArticles)
      .where(and(eq(journalArticles.slug, segments[1]!), articleIsPublic()))
      .limit(1);
    if (row) return row.title;
  }

  // "/events/past" and "/events/recordings" are code routes, not events, and
  // fall through this to the page lookup — which will not find them either,
  // because they are not editable pages. Both end as null, which is correct.
  if (segments[0] === "events" && segments.length === 2) {
    const [row] = await db
      .select({ title: events.title })
      .from(events)
      .where(and(eq(events.slug, segments[1]!), eq(events.published, true)))
      .limit(1);
    if (row) return row.title;
  }

  // Everything else the Society can edit. `getPublishedPage` reads `published` only,
  // so an unpublished page is indistinguishable from one that never existed —
  // exactly the answer wanted here.
  const page = await getPublishedPage(segments.join("/"));
  return page?.heading || page?.title || null;
}
