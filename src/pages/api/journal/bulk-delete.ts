import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { deleteArticles } from "../../../services/journal.js";

// Bulk-delete articles (admin). POST { ids: string[] } → { deleted: N }.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  let ids: string[];
  try {
    ids = ((await request.json()) as { ids?: string[] }).ids ?? [];
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  if (!Array.isArray(ids) || ids.length === 0) return Response.json({ error: "no ids" }, { status: 400 });
  const deleted = await deleteArticles(locals.actor, ids);
  return Response.json({ deleted });
});
