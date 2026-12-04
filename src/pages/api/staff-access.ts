import type { APIRoute } from "astro";

import { jsonRoute } from "../../services/authz.js";
import { staffHolders } from "../../services/staff-roles.js";

// Who holds each staff role (Reports → Staff access, superadmin). The matrix
// beside it needs no call: it is `ACCESS`, which the admin bundle holds.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => Response.json({ staff: await staffHolders(locals.actor) }));
