import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { externalReportsOverview, reportsIndexFigures, visibleDownloads, visibleExternalReports, visibleReports } from "../../../services/reports.js";

// Which reports this actor may see — the admin renders its index from this rather
// than from the full catalogue, so a role never sees a report it can't open.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  const [reports, { overview, sparks }, externalOverview] = await Promise.all([visibleReports(locals.actor), reportsIndexFigures(locals.actor), externalReportsOverview(locals.actor)]);
  return Response.json({ reports, overview, sparks, external: visibleExternalReports(locals.actor), externalOverview, downloads: visibleDownloads(locals.actor) });
});
