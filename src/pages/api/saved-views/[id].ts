import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { deleteSavedView } from "../../../services/saved-views.js";

// Delete a saved view (personal: owner only; shared: superadmin only; system: never).
export const prerender = false;

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  const ok = await deleteSavedView(locals.actor, params.id ?? "");
  if (!ok) return Response.json({ error: "not found or protected" }, { status: 404 });
  return Response.json({ ok: true });
});
