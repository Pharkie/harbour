import type { APIRoute } from "astro";

import { getSubmissionForMember } from "../../../../services/accreditation.js";
import { jsonRoute } from "../../../../services/authz.js";

// A member's latest accreditation/renewal submission (CPD + insurance +
// supervision sign-off status). Admin-only.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  return Response.json({ submission: await getSubmissionForMember(locals.actor, params.id ?? "") });
});
