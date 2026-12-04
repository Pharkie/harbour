import type { APIRoute } from "astro";

import { PUBLISH_FROM, type PublishFrom } from "../../../../../lib/site-blocks.js";
import { jsonRoute } from "../../../../../services/authz.js";
import { publishPage, unpublishPage } from "../../../../../services/site-pages.js";

// Publish a page, or take it off the site. Two verbs on one route because they
// are the same decision in two directions, and the draft survives either way.
//
// POST takes `{ from }`: `"draft"` (the default, the editor's Publish) or
// `"last-published"` (a row's on the Pages screen, which puts a page back as it
// was when it came off). See `PUBLISH_FROM` in lib/site-blocks.ts.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body: unknown = await request.json().catch(() => null);
  const from = body && typeof body === "object" ? (body as { from?: unknown }).from : undefined;
  if (from !== undefined && !(PUBLISH_FROM as readonly unknown[]).includes(from)) {
    return Response.json({ error: `from must be one of ${PUBLISH_FROM.join(", ")}` }, { status: 400 });
  }
  return Response.json(await publishPage(locals.actor, params.id!, (from as PublishFrom | undefined) ?? "draft"));
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => Response.json(await unpublishPage(locals.actor, params.id!)));
