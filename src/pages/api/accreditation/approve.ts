import type { APIRoute } from "astro";

import { approveSubmissions } from "../../../services/accreditation.js";
import { jsonRoute } from "../../../services/authz.js";

// Bulk-approve renewals from the review queue. POST { ids } → approves each
// (status + audit record + member email). Officer/admin only.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  let body: { ids?: string[] };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  return Response.json(await approveSubmissions(locals.actor, body.ids ?? []));
});
