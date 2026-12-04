import type { APIRoute } from "astro";

import { jsonRoute, ServiceError } from "../../../../../services/authz.js";
import { dischargeErasureRequest } from "../../../../../services/erasure-requests.js";

// Recording that an erasure request has been MET (design Rev B §30).
//
// Without this route the §30 record, "received on the 3rd, completed on the
// 19th", cannot be written, and a request answered by archiving alone stays
// "due" on the People chip for ever.
//
// Keyed by REQUEST id, not member id: the request outlives the person (its
// member_id is `set null` by the erasure), and discharging one whose record is
// already gone is exactly the case that most needs to be reachable.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { note?: string } = {};
  try {
    body = await request.json();
  } catch {
    // A note is optional, so an empty body is a valid discharge.
  }
  const ok = await dischargeErasureRequest(locals.actor, params.id ?? "", body.note ?? null);
  // Already discharged, or no such request — either way there is nothing to do
  // and saying so beats a 200 that implies something changed.
  if (!ok) throw new ServiceError("not_found", "That request is already recorded as completed, or doesn't exist.");
  return Response.json({ ok: true });
});
