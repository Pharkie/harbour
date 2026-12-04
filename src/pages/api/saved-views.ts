import type { APIRoute } from "astro";

import { jsonRoute } from "../../services/authz.js";
import { createSavedView, listSavedViewsForPeople } from "../../services/saved-views.js";
import type { SavedViewFilter } from "../../db/schema/saved-views.js";

// Saved views for the People list + email audiences. GET list (system + shared +
// own personal); POST create (personal or shared). Admin-only.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  return Response.json({ views: await listSavedViewsForPeople(locals.actor) });
});

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  let body: { name?: unknown; filter?: unknown; scope?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  if (typeof body.name !== "string" || !body.filter || typeof body.filter !== "object") {
    return Response.json({ error: "name and filter are required" }, { status: 400 });
  }
  const view = await createSavedView(locals.actor, {
    name: body.name,
    filter: body.filter as SavedViewFilter,
    scope: body.scope === "shared" ? "shared" : "personal",
  });
  return Response.json({ view });
});
