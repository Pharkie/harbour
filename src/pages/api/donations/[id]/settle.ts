import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { markRefundSettled } from "../../../../services/refund-settle.js";

// Staff mark a refund note as settled by hand. No money moves.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as { outcome?: unknown; reason?: unknown };
  await markRefundSettled(locals.actor, params.id ?? "", body);
  return Response.json({ ok: true });
});
