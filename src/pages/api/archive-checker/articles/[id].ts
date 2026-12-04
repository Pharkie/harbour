import type { APIRoute } from "astro";

import { getCheckerArticle } from "../../../../services/archive-checker.js";
import { errorStatus, ServiceError } from "../../../../services/authz.js";

// One article for the review screen: metadata, body HTML, end-matter counts,
// references, PDF galley pointer and full review history.
export const prerender = false;

export const GET: APIRoute = async ({ params, locals }) => {
  try {
    const article = await getCheckerArticle(locals.actor, params.id ?? "");
    if (!article) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({ article });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
