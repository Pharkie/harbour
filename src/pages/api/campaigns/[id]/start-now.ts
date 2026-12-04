import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../services/authz.js";
import { startCampaignNow } from "../../../../services/campaigns.js";

// Skip the rest of the countdown and start sending immediately. Refused unless
// the campaign is `starting` — which it never is when the delay is set to Off.
// POST → the service's own result. Staff-gated by assertSection(actor, "emails", "write")
// inside the service, like every other campaign route.
export const prerender = false;

export const POST: APIRoute = async ({ params, locals }) => {
  try {
    return Response.json(await startCampaignNow(locals.actor, params.id ?? ""));
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
