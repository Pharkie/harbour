import type { APIRoute } from "astro";

import { jsonRoute } from "../../services/authz.js";
import { getSettings, updateSettings, type SettingsUpdate } from "../../services/settings.js";

export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  return Response.json({ settings: await getSettings(locals.actor) });
});

export const PATCH: APIRoute = jsonRoute(async ({ request, locals }) => {
  let body: SettingsUpdate;
  try {
    body = (await request.json()) as SettingsUpdate;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  return Response.json({ settings: await updateSettings(locals.actor, body) });
});
