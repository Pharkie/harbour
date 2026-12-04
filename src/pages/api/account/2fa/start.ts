import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../services/authz.js";
import { startEnrolment } from "../../../../services/two-factor.js";

// Begin TOTP enrolment → { secret, uri, qrSvg } to scan.
export const prerender = false;

export const POST: APIRoute = async ({ locals }) => {
  try { return Response.json(await startEnrolment(locals.actor)); }
  catch (err) { if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) }); throw err; }
};
