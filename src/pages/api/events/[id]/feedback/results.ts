import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { getFeedbackResults } from "../../../../../services/event-feedback.js";

// The event's feedback results: counts, averages, the recommend score and
// every answer, each named only where its setting shows a name.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  return Response.json(await getFeedbackResults(locals.actor, params.id ?? ""));
});
