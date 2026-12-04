import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { addConferenceCall, listConferenceCalls } from "../../../../services/conference-calls.js";

// The emails a conference sends about its call for proposals: list them, add
// one. One email is changed or deleted at ./proposal-calls/[callId]. The
// journal's /api/journal/issues/[id]/calls, for an event.
//
// Gated per event inside the service (services/event-access.ts), so a
// Conference organiser reaches a conference's and nothing else's.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  return Response.json(await listConferenceCalls(locals.actor, params.id ?? ""));
});

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { offsetDays?: number; template?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  return Response.json(await addConferenceCall(locals.actor, params.id ?? "", Number(body.offsetDays), String(body.template ?? "call")));
});
