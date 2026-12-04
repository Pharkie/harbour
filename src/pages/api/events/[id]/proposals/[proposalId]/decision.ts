import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../../services/authz.js";
import { decideProposal } from "../../../../../../services/event-proposals.js";

// Accept or decline a proposal, `{ decision: "accepted" | "declined", note }`.
// The proposer is emailed from the queue. The reviewers only (the service checks).
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { decision?: unknown; note?: unknown };
  try {
    body = (await request.json()) as { decision?: unknown; note?: unknown };
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  return Response.json(await decideProposal(locals.actor, params.id ?? "", params.proposalId ?? "", body));
});
