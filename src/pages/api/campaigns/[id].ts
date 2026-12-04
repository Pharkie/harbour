import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { deleteCampaign, getCampaign, saveDraft } from "../../../services/campaigns.js";
import { parseBlocks } from "../../../services/email-templates.js";

// A single campaign with its message body + per-recipient outcomes. Admin-only.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const campaign = await getCampaign(locals.actor, params.id ?? "");
  if (!campaign) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ campaign });
});

// Update a draft. PATCH { subject, blocks, audienceKey, category, testEmails } → { id }.
export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json()) as { subject?: string; blocks?: unknown; audienceKey?: string | null; audienceMemberIds?: unknown; category?: string; testEmails?: unknown; fromAddress?: string | null; respectOptOut?: boolean };
  const result = await saveDraft(locals.actor, {
    id: params.id ?? "",
    subject: String(body.subject ?? ""),
    blocks: parseBlocks(body.blocks),
    audienceKey: body.audienceKey ?? null,
    audienceMemberIds: Array.isArray(body.audienceMemberIds) ? body.audienceMemberIds.map(String) : undefined,
    category: body.category,
    testEmails: Array.isArray(body.testEmails) ? body.testEmails.map(String) : undefined,
    fromAddress: body.fromAddress ?? null,
    respectOptOut: body.respectOptOut,
  });
  return Response.json(result);
});

// Remove a draft. Drafts only — the service refuses a sent campaign, because
// that row is the record of what members actually received.
export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  await deleteCampaign(locals.actor, params.id ?? "");
  return Response.json({ ok: true });
});
