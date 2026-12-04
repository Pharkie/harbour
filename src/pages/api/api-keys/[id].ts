import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { setApiKeyPaused } from "../../../services/api-keys.js";

// A superadmin pauses or resumes anyone's key: PATCH { paused }.
export const prerender = false;

export const PATCH: APIRoute = jsonRoute(async ({ request, params, locals }) => {
  const body = (await request.json().catch(() => ({}))) as { paused?: unknown };
  return Response.json({ key: await setApiKeyPaused(locals.actor, params.id ?? "", body.paused === true) });
});
