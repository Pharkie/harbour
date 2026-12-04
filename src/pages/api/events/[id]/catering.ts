import type { APIRoute } from "astro";

import { jsonRoute, ServiceError } from "../../../../services/authz.js";
import { cateringList } from "../../../../services/event-attendees.js";

// One event's catering list: attendees and speakers, names and dietary
// requirements only. Events (read), as the attendee list.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals, params }) => {
  const out = await cateringList(locals.actor, params.id ?? "");
  if (!out) throw new ServiceError("not_found", "Event not found");
  return Response.json({ rows: out.rows });
});
