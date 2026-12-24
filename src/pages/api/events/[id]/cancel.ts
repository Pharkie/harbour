import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { cancelEvent } from "../../../../services/events.js";

// Call off a whole event: everyone booked is REFUNDED and emailed, their bookings
// are cancelled, and the Zoom meeting is removed. Distinct from unpublishing — the
// public page keeps saying so, because people booked it. Events write.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { reason?: string } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    // A bare POST with no body is a valid "cancel, no reason given".
  }
  const res = await cancelEvent(locals.actor, params.id ?? "", { reason: body.reason });
  if (!res.ok) {
    return Response.json({ error: res.reason === "already" ? "This event is already cancelled." : "Event not found." }, { status: res.reason === "already" ? 409 : 404 });
  }
  return Response.json({ ok: true, notified: res.notified, refunded: res.refunded, refundFailures: res.refundFailures, refundsUnconfirmed: res.refundsUnconfirmed });
});
