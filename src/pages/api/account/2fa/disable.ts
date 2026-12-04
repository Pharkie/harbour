import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../services/authz.js";
import { clientIp } from "../../../../services/rate-limit.js";
import { disableTwoFactor } from "../../../../services/two-factor.js";

// Turn 2FA off — requires a current code (or backup code).
export const prerender = false;

export const POST: APIRoute = async ({ locals, request, clientAddress }) => {
  try {
    const body = (await request.json()) as { code?: string };
    await disableTwoFactor(locals.actor, String(body.code ?? ""), clientIp(request, clientAddress));
    return new Response(null, { status: 204 });
  } catch (err) { if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) }); throw err; }
};
