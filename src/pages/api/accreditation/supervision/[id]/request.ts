import type { APIRoute } from "astro";

import { requestSupervisorConfirmation } from "../../../../../services/accreditation.js";
import { jsonRoute } from "../../../../../services/authz.js";
import { trustedOrigin } from "../../../../../lib/allowed-hosts.js";

// Issue a confirmation link for one supervision arrangement (a member can list
// several supervisors; each confirms their own). People-write only. The
// supervisor is emailed the link; the link itself comes back only when it could
// not be emailed, so the officer never holds a working link to somebody else's
// inbox (see requestSupervisorConfirmation).
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const result = await requestSupervisorConfirmation(locals.actor, params.id ?? "", { baseUrl: trustedOrigin(new URL(request.url)) });
  if (!result) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json(result);
});
