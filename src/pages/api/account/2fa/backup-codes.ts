import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../services/authz.js";
import { regenerateBackupCodes } from "../../../../services/two-factor.js";

// Regenerate backup codes (invalidates the old set).
export const prerender = false;

export const POST: APIRoute = async ({ locals }) => {
  try { return Response.json(await regenerateBackupCodes(locals.actor)); }
  catch (err) { if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) }); throw err; }
};
