import type { APIRoute } from "astro";

import { assertSuperadmin, jsonRoute } from "../../../services/authz.js";
import { allKeysPaused, setAllKeysPaused } from "../../../services/api-keys.js";

// Pause-all for superadmins: GET → { paused }, POST { paused } sets it.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  assertSuperadmin(locals.actor);
  return Response.json({ paused: await allKeysPaused() });
});

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as { paused?: unknown };
  return Response.json({ paused: await setAllKeysPaused(locals.actor, body.paused === true) });
});
