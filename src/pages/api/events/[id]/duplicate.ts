import type { APIRoute } from "astro";

import { jsonRoute, ServiceError } from "../../../../services/authz.js";
import { duplicateEvent } from "../../../../services/events.js";

// Copy an event into a new draft (§147, the Status… menu's first item).
//
// POST because it creates a row. It returns the new id and nothing else — the
// record's own GET is what the client then loads, so there is one description of
// an event on the wire rather than two.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ locals, params }) => {
  const made = await duplicateEvent(locals.actor, params.id ?? "");
  if (!made) throw new ServiceError("not_found", "Event not found");
  return Response.json(made);
});
