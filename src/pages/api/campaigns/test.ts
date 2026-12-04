import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { sendTestCampaign, type ComposeInput } from "../../../services/campaigns.js";
import { parseBlocks } from "../../../services/email-templates.js";
import { clientIp, consume } from "../../../services/rate-limit.js";

// Send the composed message to the test recipients (the acting admin's own
// address by default): a real inbox check before the live send. Dormant until
// SES is configured.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ locals, request, clientAddress }) => {
  // Sends to up to 25 arbitrary recipients — cap per actor so a compromised
  // emails-role session can't use it as a relay once SES is live.
  const key = locals.actor?.id ?? clientIp(request, clientAddress);
  if (!(await consume(`test-send:${key}`, 10, 60 * 60))) {
    return Response.json({ error: "Too many test sends — try again in a little while." }, { status: 429 });
  }
  const b = (await request.json()) as { subject?: string; blocks?: unknown; toEmails?: unknown };
  const result = await sendTestCampaign(locals.actor, {
    subject: String(b.subject ?? ""),
    blocks: parseBlocks(b.blocks),
    toEmails: Array.isArray(b.toEmails) ? b.toEmails.map(String) : undefined,
  } satisfies ComposeInput);
  return Response.json(result);
});
