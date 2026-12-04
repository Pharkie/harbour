import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../services/authz.js";
import { confirmEnrolment } from "../../../../services/two-factor.js";

// Confirm enrolment with an app code → activate + return one-time backup codes.
export const prerender = false;

export const POST: APIRoute = async ({ locals, request }) => {
  try {
    const body = (await request.json()) as { code?: string };
    return Response.json(await confirmEnrolment(locals.actor, String(body.code ?? "")));
  } catch (err) { if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) }); throw err; }
};
