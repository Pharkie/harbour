import type { APIRoute } from "astro";

import { createTier, reorderTiers, type TierInput } from "../../../services/membership-tiers.js";
import { listTierOptions } from "../../../services/membership.js";
import { jsonRoute, ServiceError } from "../../../services/authz.js";
import { reaches } from "../../../lib/capabilities.js";

// The tier vocabulary on its own, for the admin screens that are not backed by
// the People fetch — "Add person" offers a tier picker without ever loading
// the register. `/api/members` carries the same
// list beside the people it describes; both call `listTierOptions()`, so there
// is one source and no second copy to drift.
//
// To any role that reads a person's tier, whole or as an audience's part: the
// People list's tier facet and column (the Emails admin's included), a
// record's membership (the Registration officer).
// A tier's name and price are on the public /membership page anyway.
//
// POST adds a tier and PUT replaces the whole ordering; both are superadmin,
// asserted in services/membership-tiers.ts rather than here — see its header.
// The management screen's own read is `./manage`, which carries the columns and
// the counts this list deliberately does not.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  if (!reaches(locals.actor, "person.membership")) throw new ServiceError("forbidden", "You don't have access to this area");
  return Response.json({ tiers: await listTierOptions() });
});

export const POST: APIRoute = jsonRoute(async ({ locals, request }) => {
  const body = (await request.json().catch(() => null)) as TierInput | null;
  if (!body) return Response.json({ error: "invalid JSON" }, { status: 400 });
  return Response.json({ tier: await createTier(locals.actor, body) });
});

// PUT, because it REPLACES the order rather than nudging one row: the screen
// sends every tier id in the order they should read. Two "move up" requests
// crossing would leave two tiers sharing a position, and `sort_order` is what
// the public /membership page reads.
export const PUT: APIRoute = jsonRoute(async ({ locals, request }) => {
  const body = (await request.json().catch(() => null)) as { ids?: unknown } | null;
  if (!body || !Array.isArray(body.ids) || body.ids.some((id) => typeof id !== "string")) {
    return Response.json({ error: "Send `ids`: every tier id, in the order they should read." }, { status: 400 });
  }
  return Response.json({ tiers: await reorderTiers(locals.actor, body.ids as string[]) });
});
