import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { decideProposals } from "../../../../../services/event-proposals.js";

// Accept or decline several proposals at once, `{ ids, decision, note }`: the
// ticked rows of the Proposals tab. Each proposer is emailed from the queue, as
// for one. The reviewers only (the service checks).
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { ids?: unknown; decision?: unknown; note?: unknown };
  try {
    body = (await request.json()) as { ids?: unknown; decision?: unknown; note?: unknown };
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  return Response.json(await decideProposals(locals.actor, params.id ?? "", body));
});
