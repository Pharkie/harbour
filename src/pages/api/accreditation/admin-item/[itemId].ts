import type { APIRoute } from "astro";

import { deleteAdminItem } from "../../../../services/accreditation.js";
import { jsonRoute } from "../../../../services/authz.js";

// Registration Officer removes one officer-added item (note or file). Officer
// (people:write) only — enforced in the service.
export const prerender = false;

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  const ok = await deleteAdminItem(locals.actor, params.itemId ?? "");
  if (!ok) return Response.json({ error: "Not found" }, { status: 404 });
  return Response.json({ ok: true });
});
