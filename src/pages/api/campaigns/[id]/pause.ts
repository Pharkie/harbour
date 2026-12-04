import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../services/authz.js";
import { pauseCampaign } from "../../../../services/campaigns.js";

// Pause a running send — nothing new is dispatched; queued rows stay queued.
// POST → the service's own result. Staff-gated by assertSection(actor, "emails", "write")
// inside the service, like every other campaign route.
export const prerender = false;

export const POST: APIRoute = async ({ params, locals }) => {
  try {
    return Response.json(await pauseCampaign(locals.actor, params.id ?? ""));
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
