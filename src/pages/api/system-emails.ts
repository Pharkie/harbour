import type { APIRoute } from "astro";

import { jsonRoute } from "../../services/authz.js";
import { canSeeUkcpRenewals } from "../../services/settings.js";
import { listSystemEmails, systemEmailFactsByKey } from "../../services/system-emails.js";

// The catalogue of automated/transactional emails (Emails → System emails). Admin-only.
// The UKCP group is the renewal feature's, and goes while the UKCP renewals
// switch hides it from the reader (lib/ukcp-renewals.ts).
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  const statuses = await systemEmailFactsByKey(locals.actor);
  const emails = listSystemEmails(locals.actor).map((e) => ({ ...e, ...statuses[e.key] }));
  const ukcp = await canSeeUkcpRenewals(locals.actor);
  return Response.json({ emails: ukcp ? emails : emails.filter((e) => e.category !== "ukcp") }, { headers: { "Cache-Control": "no-store" } });
});
