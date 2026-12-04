import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../services/authz.js";
import { listCampaignTemplates, saveCampaignTemplate } from "../../../services/campaigns.js";
import { parseBlocks } from "../../../services/email-templates.js";

// Saved campaign templates (staff-only via the service's assertSection(actor, "emails", …)).
// GET → the templates the composer can start from. POST → save the current draft
// as a template (or update one by id).
export const prerender = false;

export const GET: APIRoute = async ({ locals }) => {
  try {
    return Response.json({ templates: await listCampaignTemplates(locals.actor) });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};

export const POST: APIRoute = async ({ locals, request }) => {
  try {
    const body = (await request.json()) as { id?: string; name?: string; subject?: string; blocks?: unknown };
    const result = await saveCampaignTemplate(locals.actor, {
      id: body.id,
      name: String(body.name ?? ""),
      subject: String(body.subject ?? ""),
      blocks: parseBlocks(body.blocks),
    });
    return Response.json(result);
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
