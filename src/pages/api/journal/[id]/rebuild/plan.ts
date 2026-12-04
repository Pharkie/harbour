import type { APIRoute } from "astro";

import { articleRebuildPlan } from "../../../../../services/article-rebuild.js";
import { jsonRoute } from "../../../../../services/authz.js";

// What the rebuild produced, checked against what is there now. Read-only:
// nothing is replaced until the confirm route.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const plan = await articleRebuildPlan(locals.actor, params.id!);
  return Response.json({ plan });
});
