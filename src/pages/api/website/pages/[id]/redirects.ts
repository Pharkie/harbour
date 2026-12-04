import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { deleteRedirect, listRedirects } from "../../../../../services/site-pages.js";

// The addresses that used to serve this page. Written automatically when a page
// moves; removable, because a redirect kept forever holds an address hostage.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) =>
  Response.json({ redirects: await listRedirects(locals.actor, params.id!) }),
);

export const DELETE: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as { redirectId?: string };
  if (!body.redirectId) return Response.json({ error: "Which redirect?" }, { status: 400 });
  await deleteRedirect(locals.actor, params.id!, body.redirectId);
  return new Response(null, { status: 204 });
});
