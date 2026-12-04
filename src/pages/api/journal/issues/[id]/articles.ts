import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { reorderIssueArticles } from "../../../../../services/journal.js";

// An issue's table of contents, as an order.
//
// PUT, because it REPLACES the running order rather than nudging one row: the
// screen sends every article id in the issue in the order it should read. Two
// "move up" requests crossing would leave two articles sharing a position, and
// that position is what the public issue page reads.
export const prerender = false;

export const PUT: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => null)) as { ids?: unknown } | null;
  if (!body || !Array.isArray(body.ids) || body.ids.some((id) => typeof id !== "string")) {
    return Response.json({ error: "Send `ids`: every article id in the issue, in the order it should read." }, { status: 400 });
  }
  const issue = await reorderIssueArticles(locals.actor, params.id ?? "", body.ids as string[]);
  if (!issue) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ issue });
});
