import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { findFeedbackWriter } from "../../../../../services/event-feedback.js";

// Who wrote an answer given under "Hidden from organisers": a superadmin's
// look-up, on the audit trail. POST `{ responseId }`.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as { responseId?: unknown };
  return Response.json(await findFeedbackWriter(locals.actor, params.id ?? "", typeof body.responseId === "string" ? body.responseId : ""));
});
