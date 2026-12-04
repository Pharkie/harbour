import type { APIRoute } from "astro";

import { jsonRoute, ServiceError } from "../../../../services/authz.js";
import { erasureRequestsFor, logErasureRequest } from "../../../../services/erasure-requests.js";

// Logging an erasure request against one person (design Rev B §30, §41).
//
// Logging one ARCHIVES the record immediately — that happens in the service, and
// it is the point rather than a side effect: while a request is open the person
// must be out of the directory and every mailing straight away.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  return Response.json({ requests: await erasureRequestsFor(locals.actor, params.id ?? "") });
});

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { receivedAt?: string; arrivedVia?: string; covers?: string } = {};
  try {
    body = await request.json();
  } catch {
    throw new ServiceError("invalid", "Expected a JSON body.");
  }
  if (!body.receivedAt) throw new ServiceError("invalid", "When did the request arrive?");
  // Parsed here so a malformed date is a 400 rather than an Invalid Date landing
  // in the column and a due date of NaN.
  const receivedAt = new Date(body.receivedAt);
  if (Number.isNaN(receivedAt.getTime())) throw new ServiceError("invalid", "That arrival date isn't a date.");

  const req = await logErasureRequest(locals.actor, params.id ?? "", {
    receivedAt,
    arrivedVia: body.arrivedVia ?? "",
    covers: body.covers ?? null,
  });
  return Response.json({ request: req });
});
