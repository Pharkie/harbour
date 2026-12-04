import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { listEventMessages, sendEventMessage } from "../../../../services/event-messages.js";

// One-off notes on an event. GET lists every note sent, to attendees and to
// speakers alike (events:read); POST sends one { subject, body } to everyone
// booked (events:write). The note to speakers is ./messages/speakers.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const messages = await listEventMessages(locals.actor, params.id ?? "");
  return Response.json({ messages });
});

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json()) as { subject?: string; body?: string };
  const result = await sendEventMessage(locals.actor, params.id ?? "", String(body.subject ?? ""), String(body.body ?? ""));
  return Response.json(result);
});
