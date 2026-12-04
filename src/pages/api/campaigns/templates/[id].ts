import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../services/authz.js";
import { deleteCampaignTemplate, getCampaignTemplate } from "../../../../services/campaigns.js";

// A single saved template. GET → its content (load into the composer).
// DELETE → remove it. Staff-only via the service's assertSection(actor, "emails", …).
export const prerender = false;

export const GET: APIRoute = async ({ locals, params }) => {
  try {
    const template = await getCampaignTemplate(locals.actor, params.id ?? "");
    if (!template) return Response.json({ error: "Not found" }, { status: 404 });
    return Response.json({ template });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};

export const DELETE: APIRoute = async ({ locals, params }) => {
  try {
    await deleteCampaignTemplate(locals.actor, params.id ?? "");
    return new Response(null, { status: 204 });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
