import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { eventAttendeeAudience } from "../../../../../services/event-messages.js";

// Who "Email all attendees" would reach, as a count by kind: { total, booked,
// speakers, hosts }. Events write on this event, as the send itself.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  return Response.json(await eventAttendeeAudience(locals.actor, params.id ?? ""));
});
