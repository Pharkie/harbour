import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { findMapPlace } from "../../../services/people-map-place.js";

// Where a postcode or place typed into the People map's box is (the map's gate,
// enforced in the service). `place` is null when it is neither.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ url, locals }) => {
  const place = await findMapPlace(locals.actor, url.searchParams.get("q") ?? "");
  return Response.json({ place });
});
