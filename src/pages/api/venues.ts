import type { APIRoute } from "astro";

import { jsonRoute } from "../../services/authz.js";
import { createVenue, listVenuesForAdmin } from "../../services/venues.js";

// The managed venue list (admin): reused across in-person/hybrid events.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  return Response.json({ venues: await listVenuesForAdmin(locals.actor) });
});

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as { name?: unknown; address?: unknown; city?: unknown; postcode?: unknown; mapsUrl?: unknown };
  const venue = await createVenue(locals.actor, {
    name: typeof body.name === "string" ? body.name : "",
    address: typeof body.address === "string" ? body.address : undefined,
    city: typeof body.city === "string" ? body.city : undefined,
    postcode: typeof body.postcode === "string" ? body.postcode : undefined,
    mapsUrl: typeof body.mapsUrl === "string" ? body.mapsUrl : undefined,
  });
  return Response.json({ venue });
});
