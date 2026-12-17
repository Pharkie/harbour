import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../../services/authz.js";
import { resolveProposalPrivacy } from "../../../../../../services/event-proposals.js";

export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body: unknown = await request.json().catch(() => null);
  return Response.json(await resolveProposalPrivacy(locals.actor, params.id ?? "", params.proposalId ?? "", body));
});
