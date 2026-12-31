import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { cancelTicket } from "../../../../services/events.js";

// Cancel ONE person's booking: frees their seat, revokes their personal Zoom
// link, REFUNDS what they paid, and tells them. Events write.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { reason?: string } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    // No body is fine — cancelling without a stated reason is allowed.
  }
  const res = await cancelTicket(locals.actor, params.id ?? "", { reason: body.reason });
  if (!res.ok) {
    return Response.json({ error: res.reason === "already" ? "This booking is already cancelled." : "Booking not found." }, { status: res.reason === "already" ? 409 : 404 });
  }
  return Response.json({ ok: true, notified: res.notified, refunded: res.refunded, refundFailed: res.refundFailed, refundUnconfirmed: res.refundUnconfirmed });
});
