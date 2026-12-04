import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../services/authz.js";
import { sendCampaign } from "../../../../services/campaigns.js";

// Send a saved draft to its audience. POST → { recipientCount }.
export const prerender = false;

export const POST: APIRoute = async ({ params, locals }) => {
  try {
    const result = await sendCampaign(locals.actor, params.id ?? "");
    return Response.json(result);
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
