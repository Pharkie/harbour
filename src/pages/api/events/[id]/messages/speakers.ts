import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { listSpeakerNoteRecipients, sendSpeakerNote } from "../../../../../services/event-messages.js";

// The note to an event's speakers and hosts: everyone named on its programme.
// GET lists them for the dialog, guests' addresses included (staff only), with
// `missingEmail` naming any guest speaker on an upcoming event who has none;
// POST sends one { subject, body } to each address once, and is refused while
// `missingEmail` is not empty. The sent note joins the attendee notes in
// GET /api/events/:id/messages, with audience "speakers".
// Who may do either: Events write on this event, so a Conference organiser on a
// conference (`notedEvent` in services/event-messages.ts, via assertEventAccess).
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const audience = await listSpeakerNoteRecipients(locals.actor, params.id ?? "");
  return Response.json(audience);
});

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json()) as { subject?: string; body?: string };
  const result = await sendSpeakerNote(locals.actor, params.id ?? "", String(body.subject ?? ""), String(body.body ?? ""));
  return Response.json(result);
});
