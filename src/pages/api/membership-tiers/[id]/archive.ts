import type { APIRoute } from "astro";

import { archiveTier, planTierArchive } from "../../../../services/tier-archive.js";
import { jsonRoute } from "../../../../services/authz.js";

// Retire an empty tier. GET is the dialog's read: why archiving is refused, or
// null. Superadmin, asserted in services/tier-archive.ts.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals, params }) => Response.json({ plan: await planTierArchive(locals.actor, params.id ?? "") }));

export const POST: APIRoute = jsonRoute(async ({ locals, params }) => {
  await archiveTier(locals.actor, params.id ?? "");
  return Response.json({ ok: true });
});
