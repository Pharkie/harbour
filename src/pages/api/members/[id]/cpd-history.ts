import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { listSubmissionsForMember } from "../../../../services/accreditation.js";

// A member's accreditation/CPD history, one row per registration year — the
// read-only CRM view on the member record (distinct from their /account renewal
// flow, and from the detailed latest-submission read at ./accreditation). Staff only.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  return Response.json({ years: await listSubmissionsForMember(locals.actor, params.id ?? "") });
});
