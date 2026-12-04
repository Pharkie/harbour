import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { removeFromWaitingList } from "../../../../../services/event-waiting-list.js";

// One person on an event's waiting list: staff take them off it. Events:write,
// enforced in the service.
export const prerender = false;

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  const result = await removeFromWaitingList(locals.actor, params.id ?? "", params.entryId ?? "");
  return Response.json(result, { status: result.ok ? 200 : 404 });
});
