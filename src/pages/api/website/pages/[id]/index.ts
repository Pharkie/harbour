import type { APIRoute } from "astro";

import { parsePageContent } from "../../../../../lib/site-blocks.js";
import { jsonRoute } from "../../../../../services/authz.js";
import { deletePage, getPage, movePage, saveDraft } from "../../../../../services/site-pages.js";

// One page: read it for the editor, save its draft, or delete it.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const page = await getPage(locals.actor, params.id!);
  return page ? Response.json(page) : Response.json({ error: "Not found" }, { status: 404 });
});

export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { content?: unknown; expectedUpdatedAt?: string | null };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  // Coerced here as well as in the service: the service is the authority, but
  // an editor posting a shape this doesn't recognise should lose the block, not
  // the save.
  //
  // No `slug` — the address is not part of a draft. See PUT below.
  const saved = await saveDraft(locals.actor, params.id!, { content: parsePageContent(body.content), expectedUpdatedAt: body.expectedUpdatedAt ?? null });
  return Response.json(saved);
});

/**
 * Move the page to a new address. Its own verb because for a published page it
 * happens at once: the page moves and the old address starts forwarding. Saving
 * a draft must never do that by accident.
 */
export const PUT: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as { slug?: string };
  if (!body.slug) return Response.json({ error: "Give the page an address" }, { status: 400 });
  return Response.json(await movePage(locals.actor, params.id!, body.slug));
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  await deletePage(locals.actor, params.id!);
  return new Response(null, { status: 204 });
});
