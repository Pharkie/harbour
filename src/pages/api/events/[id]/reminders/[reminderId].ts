import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { removeEventReminder } from "../../../../../services/event-reminders.js";

// Remove one automated reminder from an event. Events:write.
export const prerender = false;

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  const result = await removeEventReminder(locals.actor, params.reminderId ?? "");
  return Response.json(result, { status: result.ok ? 200 : 404 });
});
