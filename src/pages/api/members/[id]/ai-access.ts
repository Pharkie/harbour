import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { keysFor, setAiAccess } from "../../../../services/api-keys.js";

// The "AI access" tick on a staff record, that person's keys for the pause
// switch, and how many of their requests wait for them to allow or refuse.
// Superadmin only, never through a key (services/api-keys.ts).
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const id = params.id ?? "";
  const keys = await keysFor(locals.actor, id);
  return Response.json({ keys });
});

export const PATCH: APIRoute = jsonRoute(async ({ request, params, locals }) => {
  const body = (await request.json().catch(() => ({}))) as { on?: unknown };
  return Response.json({ aiAccess: await setAiAccess(locals.actor, params.id ?? "", body.on === true) });
});
