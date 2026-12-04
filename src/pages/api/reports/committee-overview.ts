import type { APIRoute } from "astro";

import { committeeOverview } from "../../../services/committee-overview.js";
import { jsonRoute } from "../../../services/authz.js";

// The Committee overview: the Society's figures as totals and trends, with no
// person in them. Held by `reports.committee-overview` (the service asks).
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  return Response.json(await committeeOverview(locals.actor));
});
