import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { events } from "../db/schema/events.js";
import { sitePages } from "../db/schema/website.js";
import { HEADLINE_OPTIONS, splitHighlights, type SnippetPart } from "../lib/journal-search.js";
import { pathIsOffline } from "../lib/site-sections.js";
import { offlineSections } from "./settings.js";

// The website-pages and events halves of site search (/search). The journal and
// the Circular are searched by their own services; this file adds the two
// sources that had no text index. One query per source, with a limit.
//
// Pages: `published` only, so a draft or unpublished page cannot match. Events:
// published only, and an event's description is public on its own page whatever
// its booking rule, so its extract is quotable to everyone.
// Never people, members or anything from the admin.

export type PageHit = { slug: string; href: string; title: string; snippet: SnippetPart[] };
export type EventHit = { slug: string; href: string; title: string; startsAt: Date; location: string | null; upcoming: boolean; cancelled: boolean; snippet: SnippetPart[] };

/** Strip tags the way a reader would see the text, for the extract. Page bodies
 *  are HTML; ts_headline is handed the visible words only. */
const visibleText = (col: ReturnType<typeof sql>) => sql`regexp_replace(${col}, '<[^>]*>', ' ', 'g')`;

const toParts = (headline: string | null): SnippetPart[] => {
  const parts = splitHighlights((headline ?? "").replace(/\s+/g, " ").trim());
  return parts.some((p) => p.hit) ? parts : [];
};

export async function searchSitePages(q: string, opts: { limit: number; offset?: number }): Promise<{ hits: PageHit[]; total: number }> {
  const query = q.trim();
  if (!query) return { hits: [], total: 0 };
  const offline = await offlineSections();
  const tsq = sql`websearch_to_tsquery('english', ${query})`;
  const match = and(isNotNull(sitePages.published), sql`${sitePages.searchTsv} @@ ${tsq}`);
  // A page filed under a section taken offline is not served, so it is not
  // offered; filtered in memory over the (small) result window.
  const ranked = await db
    .select({ slug: sitePages.slug })
    .from(sitePages)
    .where(match)
    .orderBy(sql`ts_rank_cd(${sitePages.searchTsv}, ${tsq}) desc`, sitePages.slug);
  const live = ranked.filter((r) => r.slug !== "" && !pathIsOffline(`/${r.slug}`, offline));
  const slugs = live.slice(opts.offset ?? 0, (opts.offset ?? 0) + opts.limit).map((r) => r.slug);
  if (slugs.length === 0) return { hits: [], total: live.length };
  // The extract is made for the window only: ts_headline re-tokenises its text.
  const rows = await db
    .select({
      slug: sitePages.slug,
      heading: sql<string>`${sitePages.published}->>'heading'`,
      title: sql<string>`${sitePages.published}->>'title'`,
      headline: sql<string | null>`ts_headline('english', ${visibleText(sql`coalesce(${sitePages.published}->>'body', '')`)}, ${tsq}, ${sql.raw(`'${HEADLINE_OPTIONS.replace(/'/g, "''")}'`)})`,
    })
    .from(sitePages)
    .where(inArray(sitePages.slug, slugs));
  const bySlug = new Map(rows.map((r) => [r.slug, r]));
  return {
    total: live.length,
    hits: slugs.flatMap((slug) => {
      const r = bySlug.get(slug);
      return r ? [{ slug, href: `/${slug}`, title: r.heading || r.title || slug, snippet: toParts(r.headline) }] : [];
    }),
  };
}

export async function searchSiteEvents(q: string, opts: { limit: number; offset?: number; now?: Date }): Promise<{ hits: EventHit[]; total: number }> {
  const query = q.trim();
  if (!query) return { hits: [], total: 0 };
  // Events taken offline are not served, so not offered.
  if (pathIsOffline("/events", await offlineSections())) return { hits: [], total: 0 };
  const now = (opts.now ?? new Date()).toISOString();
  const tsq = sql`websearch_to_tsquery('english', ${query})`;
  // A cancelled event is not "upcoming": it sorts with the past and is labelled.
  const notEnded = sql`(coalesce(${events.endsAt}, ${events.startsAt} + interval '2 hours') >= ${now}::timestamptz and ${events.cancelledAt} is null)`;
  const where = and(eq(events.published, true), sql`${events.searchTsv} @@ ${tsq}`);
  const [rows, counted] = await Promise.all([
    db
      .select({
        slug: events.slug,
        title: events.title,
        startsAt: events.startsAt,
        location: events.location,
        upcoming: sql<boolean>`${notEnded}`,
        cancelledAt: events.cancelledAt,
        headline: sql<string | null>`ts_headline('english', ${visibleText(sql`coalesce(${events.description}, '')`)}, ${tsq}, ${sql.raw(`'${HEADLINE_OPTIONS.replace(/'/g, "''")}'`)})`,
      })
      .from(events)
      .where(where)
      // Upcoming first (soonest), then past (most recent).
      .orderBy(sql`(${notEnded}) desc`, sql`case when ${notEnded} then ${events.startsAt} end asc`, sql`${events.startsAt} desc`)
      .limit(opts.limit)
      .offset(opts.offset ?? 0),
    db.select({ n: sql<number>`count(*)::int` }).from(events).where(where),
  ]);
  return {
    total: counted[0]?.n ?? 0,
    hits: rows.map((r) => ({ slug: r.slug, href: `/events/${r.slug}`, title: r.title, startsAt: r.startsAt, location: r.location, upcoming: r.upcoming, cancelled: r.cancelledAt != null, snippet: toParts(r.headline) })),
  };
}
