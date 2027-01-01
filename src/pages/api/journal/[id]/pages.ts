import type { APIRoute } from "astro";

import { setArticlePages, type PageRange } from "../../../../services/article-corrections.js";
import { jsonRoute } from "../../../../services/authz.js";

// An article's printed page numbers, apart from its save: the save deposits the
// DOI with Crossref again, and this never does.
export const prerender = false;

export const PUT: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => null)) as { firstPage?: number | null; lastPage?: number | null; expected?: PageRange } | null;
  // Both keys, even to clear them: a body that says nothing changes nothing.
  if (body?.firstPage === undefined || body.lastPage === undefined || !body.expected) return Response.json({ error: "Couldn’t save the page numbers." }, { status: 400 });
  const done = await setArticlePages(locals.actor, params.id ?? "", { firstPage: body.firstPage, lastPage: body.lastPage }, { expected: body.expected });
  return Response.json({ ...done.after, doiStatus: done.doiStatus, published: done.published });
});
