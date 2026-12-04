import type { APIRoute } from "astro";

import { restoreTier } from "../../../../services/tier-archive.js";
import { jsonRoute } from "../../../../services/authz.js";

// Bring an archived tier back, off sale. Superadmin, asserted in the service.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ locals, params }) => {
  await restoreTier(locals.actor, params.id ?? "");
  return Response.json({ ok: true });
});
