import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { rollApiKey } from "../../../../../services/api-keys.js";
import { clientIp } from "../../../../../services/rate-limit.js";

// Roll one of the member's own keys: POST { code } → the same key with a new
// secret, shown once; the old secret stops working at once. Cookie session
// only, like every /api/account route (lib/api-key-routes.ts).
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ request, params, locals, clientAddress }) => {
  const body = (await request.json().catch(() => ({}))) as { code?: unknown };
  const rolled = await rollApiKey(locals.actor, params.id ?? "", { code: body.code, ip: clientIp(request, clientAddress) });
  return Response.json(rolled, { headers: { "cache-control": "no-store" } });
});
