import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { listReminderAudiences } from "../../../services/campaigns.js";

// The audiences (saved views) an event reminder can target — pick
// only, no creating new ones here. Events:write (you're configuring an event)
// and Emails:write (the audience is people the event has never met).
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  const audiences = await listReminderAudiences(locals.actor);
  return Response.json({ audiences });
});
