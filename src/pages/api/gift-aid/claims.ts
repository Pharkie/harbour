import type { APIRoute } from "astro";

import { jsonRoute, ServiceError } from "../../../services/authz.js";
import { fileGiftAidClaim, giftAidClaimsView } from "../../../services/gift-aid.js";

// The claims panel on the Gift Aid report: what a claim up to a day would
// carry, and the claims filed (GET); recording one as filed (POST).
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ url, locals }) => {
  return Response.json(await giftAidClaimsView(locals.actor, url.searchParams.get("upTo")));
});

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  let body: { filedOn?: unknown; upTo?: unknown; hmrcReference?: unknown; scheduleCode?: unknown } = {};
  try {
    body = await request.json();
  } catch {
    throw new ServiceError("invalid", "Expected a JSON body.");
  }
  const claim = await fileGiftAidClaim(locals.actor, { filedOn: body.filedOn, upTo: body.upTo, hmrcReference: body.hmrcReference, scheduleCode: body.scheduleCode });
  return Response.json({ claim });
});
