import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../services/authz.js";
import { scheduleCampaign, unscheduleCampaign } from "../../../../services/campaigns.js";

// Schedule a draft for a future send, or cancel the schedule. Staff-only via the
// service's assertSection(actor, "emails", "write"). POST { when: ISO } → schedule.
// DELETE → back to a plain draft.
export const prerender = false;

export const POST: APIRoute = async ({ locals, params, request }) => {
  try {
    const body = (await request.json()) as { when?: string };
    const result = await scheduleCampaign(locals.actor, params.id ?? "", String(body.when ?? ""));
    return Response.json(result);
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};

export const DELETE: APIRoute = async ({ locals, params }) => {
  try {
    await unscheduleCampaign(locals.actor, params.id ?? "");
    return new Response(null, { status: 204 });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
