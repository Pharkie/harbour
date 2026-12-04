import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { sendSystemEmailTest } from "../../../../services/system-emails.js";
import { clientIp, consume } from "../../../../services/rate-limit.js";

// Send a system email as a test (superadmin, in the service).
// POST { toEmails?: string[], eventId? } — a LIST, because the admin picks the
// recipients with the same SendTestTo control the campaign editor uses; the
// service validates, de-dupes and caps it (lib/test-recipients.ts).
// Rate-limited per actor so it can't be used as a relay once SES is live.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals, clientAddress }) => {
  const key = locals.actor?.id ?? clientIp(request, clientAddress);
  if (!(await consume(`system-test:${key}`, 20, 60 * 60))) {
    return Response.json({ error: "Too many test sends — try again in a little while." }, { status: 429 });
  }
  const body = (await request.json().catch(() => ({}))) as { toEmails?: unknown; eventId?: string };
  const result = await sendSystemEmailTest(locals.actor, params.key ?? "", {
    toEmails: Array.isArray(body.toEmails) ? body.toEmails.map(String) : undefined,
    eventId: body.eventId,
  });
  return Response.json(result);
});
