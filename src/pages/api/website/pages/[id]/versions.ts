import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { listVersions, restoreVersion } from "../../../../../services/site-pages.js";

// A page's published history, and putting one back. Restoring loads the old
// version into the DRAFT; publishing it is a separate, deliberate act.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => Response.json({ versions: await listVersions(locals.actor, params.id!) }));

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as { versionId?: string };
  if (!body.versionId) return Response.json({ error: "Which version?" }, { status: 400 });
  return Response.json(await restoreVersion(locals.actor, params.id!, body.versionId));
});
