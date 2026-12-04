import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { setApiKeyGrants } from "../../../../../services/api-keys.js";
import { clientIp } from "../../../../../services/rate-limit.js";

// One of the member's own keys: PUT { grants, code } sets its permissions.
// Widening needs a fresh two-factor code; narrowing doesn't
// (services/api-keys.ts). Cookie session only, like every /api/account route.
export const prerender = false;

export const PUT: APIRoute = jsonRoute(async ({ request, params, locals, clientAddress }) => {
  const body = (await request.json().catch(() => ({}))) as { grants?: unknown; code?: unknown };
  return Response.json({ key: await setApiKeyGrants(locals.actor, params.id ?? "", { grants: body.grants, code: body.code, ip: clientIp(request, clientAddress) }) });
});
