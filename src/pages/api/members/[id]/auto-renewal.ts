import type { APIRoute } from "astro";

import { jsonRoute, ServiceError } from "../../../../services/authz.js";
import { turnOffAutoRenewalForMember } from "../../../../services/membership.js";

// The office turns a member's auto-renewal off for them: Stripe stops at the
// end of the period already paid for. `{ reason, email }`: `email` is the
// dialog's Email the member box. Turning it back on is the member's own,
// on /account, so this route only turns it off. A live Stripe refusal changed
// nothing, and answers 502 with the dialog's error.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => null)) as { reason?: unknown; email?: unknown } | null;
  if (!body) throw new ServiceError("invalid", "Expected a JSON body.");
  const res = await turnOffAutoRenewalForMember(locals.actor, params.id ?? "", { reason: body.reason, email: body.email });
  if (!res.ok) return Response.json({ error: res.error }, { status: 502 });
  return Response.json(res);
});
