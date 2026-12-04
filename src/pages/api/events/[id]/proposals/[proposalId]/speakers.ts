import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../../services/authz.js";
import { addProposalToSpeakers } from "../../../../../../services/event-proposals.js";

// Add an accepted proposal's proposer to the event's speakers. The reviewers only.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, locals }) => {
  return Response.json(await addProposalToSpeakers(locals.actor, params.id ?? "", params.proposalId ?? ""));
});
