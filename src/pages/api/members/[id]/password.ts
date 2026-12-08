import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { issueAdminResetLink } from "../../../../services/password-reset.js";
import { trustedOrigin } from "../../../../lib/allowed-hosts.js";

// Issue a password reset link for a member from the admin. POST { route }.
// Superadmin only (enforced in the service).
//
// `route: "send"` emails the link and returns no link; `route: "copy"` returns
// it and sends nothing. There is deliberately no way to SET a password here —
// see issueAdminResetLink.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, url, locals }) => {
  let body: { route?: string };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const route = body.route === "copy" ? "copy" : "send";
  const out = await issueAdminResetLink(locals.actor, params.id ?? "", { baseUrl: trustedOrigin(url), route });
  return Response.json({ ok: true, ...out });
});
