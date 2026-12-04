import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { previewCampaign, type ComposeInput } from "../../../services/campaigns.js";
import { parseBlocks } from "../../../services/email-templates.js";

// Render the composed message in the chosen design + locked frame, so the
// composer can show a true preview before sending. Admin-only. Returns HTML.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ locals, request }) => {
  const b = (await request.json()) as { subject?: string; blocks?: unknown };
  const { html } = previewCampaign(locals.actor, {
    subject: String(b.subject ?? ""),
    blocks: parseBlocks(b.blocks),
  } satisfies ComposeInput);
  return Response.json({ html });
});
