import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { deleteApiKey, setApiKeyPaused } from "../../../../services/api-keys.js";

// One of the member's own keys: PATCH { paused } pauses or resumes it, DELETE
// deletes it (it stops working at once; the row stays for the audit trail).
export const prerender = false;

export const PATCH: APIRoute = jsonRoute(async ({ request, params, locals }) => {
  const body = (await request.json().catch(() => ({}))) as { paused?: unknown };
  return Response.json({ key: await setApiKeyPaused(locals.actor, params.id ?? "", body.paused === true) });
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  await deleteApiKey(locals.actor, params.id ?? "");
  return Response.json({ ok: true });
});
