import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { mergeAuthors, planAuthorMerge } from "../../../../../services/journal-authors.js";

// Merging `[id]` into another author. GET ?into=<id> is what the dialog states
// before it happens: the articles that move, by title, and what the survivor
// takes. POST does it.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, url, locals }) => {
  const into = url.searchParams.get("into") ?? "";
  return Response.json({ plan: await planAuthorMerge(locals.actor, params.id ?? "", into) });
});

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { into?: unknown; keepPrintedNames?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const into = typeof body.into === "string" ? body.into : "";
  return Response.json({ result: await mergeAuthors(locals.actor, params.id ?? "", into, { keepPrintedNames: body.keepPrintedNames === true }) });
});
