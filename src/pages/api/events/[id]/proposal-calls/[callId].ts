import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { removeConferenceCall, updateConferenceCall } from "../../../../../services/conference-calls.js";

// One scheduled call-for-proposals email: PATCH changes which email it sends
// and which DAY (a date, not an offset, as on a journal issue); DELETE removes
// it and takes its campaign off the schedule. A SENT one is refused by both.
export const prerender = false;

export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { sendAtDate?: string; template?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const result = await updateConferenceCall(locals.actor, params.callId ?? "", {
    ...(body.sendAtDate !== undefined ? { sendAtDate: String(body.sendAtDate) } : {}),
    ...(body.template !== undefined ? { template: String(body.template) } : {}),
  });
  return Response.json(result, { status: result.ok ? 200 : 404 });
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  const result = await removeConferenceCall(locals.actor, params.callId ?? "");
  return Response.json(result, { status: result.ok ? 200 : 404 });
});
