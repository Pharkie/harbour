import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../../services/authz.js";
import { removeIssueCall, updateIssueCall } from "../../../../../../services/journal-calls.js";

// Remove one scheduled call for contributions — the screen's ×, exactly as an
// event reminder's × removes that. The row goes and its campaign is unscheduled;
// the audit trail is the record of who did it. A SENT call is refused.
export const prerender = false;

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  const result = await removeIssueCall(locals.actor, params.callId ?? "");
  return Response.json(result, { status: result.ok ? 200 : 404 });
});

// PATCH changes which email a row sends and WHICH DAY — the issue screen's
// Edit. A DATE, not an offset: an editor moving the 9th to the 12th should
// say "the 12th", not translate it into a number of weeks. A date that is
// still the computed one leaves the row following the issue's deadline; any
// other date pins it there. Offsets remain what a NEW issue starts from, in
// Journal settings.
export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { sendAtDate?: string; template?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const result = await updateIssueCall(locals.actor, params.callId ?? "", {
    ...(body.sendAtDate !== undefined ? { sendAtDate: String(body.sendAtDate) } : {}),
    ...(body.template !== undefined ? { template: String(body.template) } : {}),
  });
  return Response.json(result, { status: result.ok ? 200 : 404 });
});
