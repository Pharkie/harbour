import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { setFeedbackSessions } from "../../../../../services/event-feedback.js";

// The sessions an event's feedback asks about, the whole list in order:
// PUT `{ sessions: [{ id?, label }] }`.
export const prerender = false;

export const PUT: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as { sessions?: unknown };
  if (!Array.isArray(body.sessions)) return Response.json({ error: "Send the sessions as a list." }, { status: 400 });
  return Response.json(await setFeedbackSessions(locals.actor, params.id ?? "", body.sessions as { id?: unknown; label?: unknown }[]));
});
