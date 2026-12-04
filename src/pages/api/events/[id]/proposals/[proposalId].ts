import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { deleteProposal, getProposal } from "../../../../../services/event-proposals.js";

// One proposal: read it (the reviewers), or delete it with its answers and
// files (whoever may write to the event). Deleting is for a guest who asks to
// be forgotten, who has no record for the member erase to reach. The services
// check who.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const proposal = await getProposal(locals.actor, params.id ?? "", params.proposalId ?? "");
  return Response.json(proposal);
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  const ok = await deleteProposal(locals.actor, params.id ?? "", params.proposalId ?? "");
  if (!ok) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ ok: true });
});
