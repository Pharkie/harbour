import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { getMemberMarketing, setMemberEmailPref, setMemberMarketingMaster } from "../../../../services/email-prefs.js";

// A member's marketing email preferences for the admin record: the master switch
// + per-category opt-outs. GET reads (people:read); PATCH toggles one thing
// (people:write) — { master: bool } or { category, subscribed }.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const prefs = await getMemberMarketing(locals.actor, params.id ?? "");
  if (!prefs) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ prefs });
});

export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json()) as { master?: boolean; category?: string; subscribed?: boolean };
  const id = params.id ?? "";
  const prefs =
    typeof body.master === "boolean"
      ? await setMemberMarketingMaster(locals.actor, id, body.master)
      : await setMemberEmailPref(locals.actor, id, String(body.category ?? ""), body.subscribed === true);
  if (!prefs) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ prefs });
});
