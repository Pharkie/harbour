import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { getCampaignForEdit } from "../../../../services/campaigns.js";

// A campaign's editable state (subject, blocks, audience) for the composer.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const draft = await getCampaignForEdit(locals.actor, params.id ?? "");
  if (!draft) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ draft });
});
