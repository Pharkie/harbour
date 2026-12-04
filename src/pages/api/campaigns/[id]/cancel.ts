import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../services/authz.js";
import { cancelCampaign } from "../../../../services/campaigns.js";

// Stop a send for good. During the countdown this is an UNDO: the campaign goes back to a draft and its queued rows are removed. Once sending, the remaining rows are settled as 'cancelled'. With the delay set to Off there is no countdown, so only the second reading is ever reachable.
// POST → the service's own result. Staff-gated by assertSection(actor, "emails", "write")
// inside the service, like every other campaign route.
export const prerender = false;

export const POST: APIRoute = async ({ params, locals }) => {
  try {
    return Response.json(await cancelCampaign(locals.actor, params.id ?? ""));
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
