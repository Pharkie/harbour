import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../../services/authz.js";
import { linkProposalToMember } from "../../../../../../services/event-proposals.js";

// Link a guest proposal to the member whose address it carries. The member is
// worked out from the address, never read from the request. The reviewers only.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, locals }) => {
  return Response.json(await linkProposalToMember(locals.actor, params.id ?? "", params.proposalId ?? ""));
});
