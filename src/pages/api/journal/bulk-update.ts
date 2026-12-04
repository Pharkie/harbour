import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { bulkUpdateArticles, type ArticleBulkPatch } from "../../../services/journal.js";

// Bulk-edit articles (admin): assign to issue / set access / set section / set
// published date for many at once. POST { ids: string[], patch } → { updated: N }.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  let body: { ids?: string[]; patch?: ArticleBulkPatch };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const ids = body.ids ?? [];
  if (!Array.isArray(ids) || ids.length === 0) return Response.json({ error: "no ids" }, { status: 400 });
  if (!body.patch || typeof body.patch !== "object") return Response.json({ error: "no patch" }, { status: 400 });
  const updated = await bulkUpdateArticles(locals.actor, ids, body.patch);
  return Response.json({ updated });
});
