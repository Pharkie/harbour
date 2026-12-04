import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { setAttendReminder } from "../../../../services/event-reminders.js";

// The attend reminder ("see you there", to booked attendees) is a per-event on/off
// toggle — PUT { enabled } (events:write). Returns the resulting AttendReminderState.
export const prerender = false;

export const PUT: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json()) as { enabled?: boolean };
  const state = await setAttendReminder(locals.actor, params.id ?? "", body.enabled === true);
  return Response.json(state);
});
