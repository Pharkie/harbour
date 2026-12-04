import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { deleteRedirect, listAllRedirects } from "../../../services/site-pages.js";

// Every old address on the site, across all pages. The per-page list under a
// page's address field answers "what was this called before"; this answers
// "does this link still work", which is the question somebody holding an old
// link actually has, and which has no page to start from.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => Response.json({ redirects: await listAllRedirects(locals.actor) }));

// Same service call as the per-page route, so "Stop forwarding" cannot mean two
// different things depending on which screen it was pressed from. pageId comes
// from the row, and deleteRedirect re-checks that the pair matches.
export const DELETE: APIRoute = jsonRoute(async ({ request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as { pageId?: string; redirectId?: string };
  if (!body.pageId || !body.redirectId) return Response.json({ error: "Which redirect?" }, { status: 400 });
  await deleteRedirect(locals.actor, body.pageId, body.redirectId);
  return new Response(null, { status: 204 });
});
