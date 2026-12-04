import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../../services/authz.js";
import { deleteSpamProposal } from "../../../../../../services/event-proposals.js";

// Mark a proposal as spam and delete it, answers and files included. Sends
// nothing, and is audited. The reviewers only.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, locals }) => {
  await deleteSpamProposal(locals.actor, params.id ?? "", params.proposalId ?? "");
  return Response.json({ ok: true });
});
