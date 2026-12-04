import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { moveFiles } from "../../../../services/site-media.js";

// Move several files into one folder (null unfiles them) in a single act, so
// a bulk move over a slow connection cannot half-happen.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const ids = Array.isArray(body.ids) ? body.ids.filter((v): v is string => typeof v === "string") : [];
  const moved = await moveFiles(locals.actor, ids, typeof body.folderId === "string" ? body.folderId : null);
  return Response.json({ moved });
});
