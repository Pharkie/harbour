import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { createApiKey, ownKeysState } from "../../../services/api-keys.js";
import { clientIp } from "../../../services/rate-limit.js";

// The signed-in member of staff's own API keys (services/api-keys.ts). Cookie
// session only: a key can never reach /api/account (lib/api-key-limits.ts) and
// the service refuses one as well.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => Response.json(await ownKeysState(locals.actor)));

/** POST { name, expiresInDays, code, grants } → the key, with its secret shown
 *  once. Without `grants`, the core set (lib/api-key-grants.ts). */
export const POST: APIRoute = jsonRoute(async ({ request, locals, clientAddress }) => {
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const made = await createApiKey(locals.actor, { name: body.name, expiresInDays: body.expiresInDays, code: body.code, grants: body.grants, ip: clientIp(request, clientAddress) });
  return Response.json(made, { headers: { "cache-control": "no-store" } });
});
