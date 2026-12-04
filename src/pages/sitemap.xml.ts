import type { APIRoute } from "astro";

import { listEvents } from "../services/events.js";
import { offlineSections } from "../services/settings.js";
import { pathIsOffline } from "../lib/site-sections.js";
import { moduleOn } from "../lib/modules.js";
import { facetDirectory, loadDirectoryPopulation } from "../services/directory.js";
import { placeCounts, standingPaths } from "../services/directory-place-pages.js";
import { listIssues, listPublishedArticleRefs } from "../services/journal.js";
import { listPublishedPageSlugs } from "../services/site-pages.js";

// Sitemap, generated from the same services the pages render from (SSR — no
// build step to go stale). Static pages + journal (issues, all published
// articles) + events + directory profiles. Content URLs carry <lastmod> from
// the record's publish/start date (a directory profile: the member record's last
// change) so crawlers can prioritise recrawls.
export const prerender = false;

// Code pages only. Editable pages are appended from the database below, so a
// page the Society creates is crawlable the day it is published, and a page that
// leaves code for the database must leave this list too, or it appears twice.
const STATIC = ["/", "/membership", "/find-a-therapist", "/events", "/events/past", "/journal", "/journal/issues", "/committee", "/contact"];

export const GET: APIRoute = async ({ url }) => {
  const origin = url.origin;
  const loc = (path: string, lastmod?: Date | null) =>
    `<url><loc>${origin}${path}</loc>${lastmod ? `<lastmod>${lastmod.toISOString().slice(0, 10)}</lastmod>` : ""}</url>`;

  // A journal this installation does not run is not read (lib/modules.ts); its
  // addresses, /journal itself among them, are dropped by `pathIsOffline`.
  const journal = moduleOn("journal");
  const [issues, events, population, articleRefs, pageSlugs] = await Promise.all([
    journal ? listIssues() : [],
    listEvents(),
    loadDirectoryPopulation(),
    journal ? listPublishedArticleRefs() : [],
    listPublishedPageSlugs(),
  ]);

  // A section taken offline drops out of the sitemap too. Leaving it in would
  // keep inviting Google to a 410, and the point of taking a section down is
  // that its content should stop being reachable — an index entry is exactly
  // how somebody still reaches it.
  const directory = facetDirectory(population, { limit: 1000, offset: 0 });
  // The place pages that hold 5 or more listed therapists; the rest say noindex.
  const placePaths = standingPaths(await placeCounts(population));
  const offline = await offlineSections();
  // Backstop for the next page that moves out of code: a slug the database
  // owns never also appears from STATIC, whatever this file says.
  const dbSlugs = new Set(pageSlugs.map((p) => `/${p.slug}`));
  const urls = [
    ...STATIC.filter((p) => !dbSlugs.has(p)).map((p) => loc(p)),
    ...pageSlugs.map((p) => loc(`/${p.slug}`, p.publishedAt)),
    ...issues.map((i) => loc(`/journal/issues/${i.slug}`, i.publishedAt)),
    ...articleRefs.map((a) => loc(`/journal/${a.slug}`, a.publishedAt)),
    ...[...events.upcoming, ...events.past].map((e) => loc(`/events/${e.slug}`, e.startsAt)),
    ...placePaths.map((p) => loc(p)),
    ...directory.entries.filter((m) => m.slug).map((m) => loc(`/find-a-therapist/${m.slug}`, m.updatedAt)),
  ].filter((u) => {
    const path = u.slice(u.indexOf(origin) + origin.length).replace(/<\/loc>.*$/, "");
    return !pathIsOffline(path, offline);
  });

  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schema/sitemap/0.9">\n${urls.join("\n")}\n</urlset>`, {
    headers: { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=3600" },
  });
};
