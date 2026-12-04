import type { APIRoute } from "astro";

import { jsonRoute, ServiceError } from "../../../../services/authz.js";
import { changeMembershipTier } from "../../../../services/membership.js";

// Move a member to another tier. The new rate applies from their next renewal.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => null)) as { toSlug?: unknown } | null;
  if (!body) throw new ServiceError("invalid", "Expected a JSON body.");
  if (typeof body.toSlug !== "string" || !body.toSlug) throw new ServiceError("invalid", "Which tier are they moving to?");
  return Response.json(await changeMembershipTier(locals.actor, params.id ?? "", { toSlug: body.toSlug }));
});
