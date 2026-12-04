import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { listExtensions } from "../../../services/extensions.js";

// The add-ons list with honest status (docs/extensions.md). Superadmin — turning an
// integration on starts pushing member data to an outside company.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  const extensions = await listExtensions(locals.actor);
  return Response.json({ extensions });
});
