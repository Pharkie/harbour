import type { APIRoute } from "astro";

import { listArticleRevisions } from "../../../../services/article-revisions.js";
import { jsonRoute } from "../../../../services/authz.js";

// The article's superseded versions, newest first. Staff only — this is the
// record of what was corrected and why, not public history.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const revisions = await listArticleRevisions(locals.actor, params.id!);
  return Response.json({ revisions });
});
