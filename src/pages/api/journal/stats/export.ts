import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { journalStatsCsv, parseStatsRange } from "../../../../services/journal-stats.js";
import { contentDisposition } from "../../../../lib/content-disposition.js";

// CSV export of the per-article usage report (every article with usage in the
// range, not just the page's top 50) — mirrors OJS "Download Report". Journal section.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ url, locals }) => {
  const range = parseStatsRange(url.searchParams.get("range"));
  const csv = await journalStatsCsv(locals.actor, range);
  return new Response(csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": contentDisposition("attachment", `journal-usage-${range}.csv`),
    },
  });
});
