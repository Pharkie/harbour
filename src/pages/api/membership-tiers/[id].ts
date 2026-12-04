import type { APIRoute } from "astro";

import { updateTier, type TierPatch } from "../../../services/membership-tiers.js";
import { jsonRoute } from "../../../services/authz.js";

// Edit one tier. Superadmin, asserted in services/membership-tiers.ts.
//
// There is no DELETE, and there must not be: `memberships.tier_id` refuses
// while anyone is on it and `membership_periods.tier_id` is ON DELETE SET NULL,
// so a delete would silently blank the tier from the whole historic record of
// who was a student and when (docs/membership-tiers.md decision 1). Retiring a
// tier is `./[id]/archive`, which sets `archived_at` and moves the people on it;
// `./[id]/restore` is the way back.
export const prerender = false;

export const PATCH: APIRoute = jsonRoute(async ({ locals, params, request }) => {
  const body = (await request.json().catch(() => null)) as TierPatch | null;
  if (!body) return Response.json({ error: "invalid JSON" }, { status: 400 });
  return Response.json({ tier: await updateTier(locals.actor, params.id ?? "", body) });
});
