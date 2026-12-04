import type { APIRoute } from "astro";

import { DEFAULT_CAMPAIGN_CATEGORY, isEmailCategory } from "../../lib/email-prefs.js";
import { jsonRoute } from "../../services/authz.js";
import { listAudiences, listCampaigns, saveDraft } from "../../services/campaigns.js";
import { parseBlocks } from "../../services/email-templates.js";

// Email campaigns REST adapter (staff-only via the service's assertSection(actor, "emails", …)).
// GET → campaigns + the audiences (saved views) the composer offers. POST → save a draft.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals, url }) => {
  // ?category= sizes the audiences for the category being composed under: a
  // member opted out of THIS category is not a recipient, so the count the
  // composer shows has to know which one it is. Unknown/absent → the composer's
  // own default, which is what a fresh campaign starts on.
  const raw = url.searchParams.get("category");
  const category = isEmailCategory(raw) ? raw : DEFAULT_CAMPAIGN_CATEGORY;
  const [campaigns, audiences] = await Promise.all([listCampaigns(locals.actor), listAudiences(locals.actor, category)]);
  return Response.json({ campaigns, audiences });
});

// Create a draft campaign. POST { subject, blocks, audienceKey, category, testEmails } → { id }.
export const POST: APIRoute = jsonRoute(async ({ locals, request }) => {
  const body = (await request.json()) as { subject?: string; blocks?: unknown; audienceKey?: string | null; audienceMemberIds?: unknown; category?: string; testEmails?: unknown; fromAddress?: string | null; respectOptOut?: boolean };
  const result = await saveDraft(locals.actor, {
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
