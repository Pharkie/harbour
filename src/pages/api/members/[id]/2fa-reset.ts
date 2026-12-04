import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../services/authz.js";
import { adminResetTwoFactor } from "../../../../services/two-factor.js";

// Superadmin: clear a member's two-factor (lost device + lost backup codes). They
// then sign in with just their password until they re-enrol.
export const prerender = false;

export const POST: APIRoute = async ({ locals, params }) => {
  try {
    await adminResetTwoFactor(locals.actor, params.id ?? "");
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ ok: false, error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
