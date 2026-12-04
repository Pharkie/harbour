import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { addEventReminder, getEventReminderState } from "../../../../services/event-reminders.js";

// Automated reminders configured on an event. GET returns the editor state
// ({ eventStartsAt, reminders }, events:read); POST adds one { audienceKey,
// offsetDays } (events:write, and emails:write: services/event-reminders.ts).
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const state = await getEventReminderState(locals.actor, params.id ?? "");
  return Response.json(state);
});

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json()) as { audienceKey?: string; offsetDays?: number };
  const result = await addEventReminder(locals.actor, params.id ?? "", String(body.audienceKey ?? ""), Number(body.offsetDays));
  return Response.json(result);
});
