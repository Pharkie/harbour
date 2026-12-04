import { moduleOn, NEWSLETTER } from "./modules.js";
import { pathIsOffline } from "./site-sections.js";
import type { AppSectionKey } from "./site-sections.js";

// Site search vocabulary: the sources a query can be filtered to. Client-safe.

export const SEARCH_SOURCES = ["pages", "events", "journal", "circular"] as const;
export type SearchSource = (typeof SEARCH_SOURCES)[number];

export const SEARCH_SOURCE_LABELS: Record<SearchSource, string> = {
  pages: "Pages and news",
  events: "Events",
  journal: "Journal articles",
  circular: NEWSLETTER.name,
};

/** Read the `source` params, keeping only known values, in the facet's order. */
export function parseSources(values: string[]): SearchSource[] {
  return SEARCH_SOURCES.filter((s) => values.includes(s));
}

/** How many a source shows in the all-sources view before its "More" link. */
export const GROUP_LIMIT = 5;
/** Per page when one source is chosen. */
export const SOURCE_PAGE_SIZE = 25;

/** The sources search may list and quote: a module this installation does not
 *  run, or a section taken offline, is not offered. (Pages are filtered per
 *  page, Events by the events search itself.) */
export function availableSources(offline: readonly AppSectionKey[]): SearchSource[] {
  return SEARCH_SOURCES.filter((s) =>
    s === "journal" ? moduleOn("journal") && !pathIsOffline("/journal", offline) : s === "circular" ? moduleOn("circular") && !pathIsOffline(NEWSLETTER.path, offline) : true,
  );
}

/** A `page` query value as a whole page number, 1..10 000: 1.5, 1e20, 1e400,
 *  negatives and words never reach a database offset raw. */
export function parsePageParam(raw: string | null): number {
  const n = Math.floor(Number(raw ?? "1"));
  return Number.isFinite(n) ? Math.min(Math.max(1, n), 10_000) : 1;
}
