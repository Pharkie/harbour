import type { APIRoute } from "astro";

import { setArticlePages } from "../../../../services/article-corrections.js";
import { jsonRoute } from "../../../../services/authz.js";

// An article's printed page numbers, apart from its save: the save deposits the
// DOI with Crossref again, and this never does.
export const prerender = false;

export const PUT: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as { firstPage?: number | null; lastPage?: number | null };
  const done = await setArticlePages(locals.actor, params.id ?? "", { firstPage: body.firstPage ?? null, lastPage: body.lastPage ?? null });
  return Response.json({ ...done.after, doiStatus: done.doiStatus });
});
