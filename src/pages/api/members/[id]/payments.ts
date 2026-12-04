import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { paymentsByMemberForAdmin } from "../../../../services/members.js";

// A member's real payment history (contributions) for the admin record. Staff only.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  return Response.json({ payments: await paymentsByMemberForAdmin(locals.actor, params.id ?? "") });
});
