import type { APIRoute } from "astro";

import { jsonRoute } from "../../services/authz.js";
import { createArticle, listArticlesForAdmin } from "../../services/journal.js";

// Thin REST adapter over the journal service for the admin SPA. No DB access
// here; SSR public pages call the service in-process instead.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  return Response.json({ articles: await listArticlesForAdmin(locals.actor) });
});

// Create a draft article → returns its id (the editor then navigates to it).
export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  let body: { title?: unknown; issueId?: unknown; sectionId?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const title = typeof body.title === "string" ? body.title : "Untitled";
  // issueId/sectionId let an article be created straight into an issue, which is
  // how an issue gets built one article at a time when the whole-issue PDF
  // cannot be processed.
  return Response.json(
    await createArticle(locals.actor, title, {
      issueId: typeof body.issueId === "string" ? body.issueId : undefined,
      sectionId: typeof body.sectionId === "string" ? body.sectionId : undefined,
    }),
  );
});
