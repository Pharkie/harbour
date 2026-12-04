import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { listMembersForMap } from "../../../services/members.js";

// Every geocoded member, for the admin People "Map" view. Admin-only (people:read,
// enforced in the service). The public directory map has its own opt-in-only feed.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  const members = await listMembersForMap(locals.actor);
  return Response.json({ members });
});
