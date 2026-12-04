import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { getJournalStats, parseStatsRange } from "../../../services/journal-stats.js";

// The journal Stats page payload: totals, top articles/issues/authors,
// open-vs-paywall split, monthly trend. ?range=30d|12m|all. Journal section.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ url, locals }) => {
  const stats = await getJournalStats(locals.actor, parseStatsRange(url.searchParams.get("range")));
  return Response.json({ stats });
});
