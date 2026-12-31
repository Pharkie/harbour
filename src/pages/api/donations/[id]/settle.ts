import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { changeRefundSettled, markRefundSettled } from "../../../../services/refund-settle.js";

// Staff mark a refund note as settled by hand, or change what they said
// (`change`). No money moves.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as { change?: unknown; outcome?: unknown; reason?: unknown; pennies?: unknown; amount?: unknown };
  await (body.change === true ? changeRefundSettled : markRefundSettled)(locals.actor, params.id ?? "", body);
  return Response.json({ ok: true });
});
