import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { ensureEventProposalForm, getEventProposalForm, setProposalsCloseOn } from "../../../../services/event-proposals.js";

// The event's call for proposals form: which one it is (GET, null before the
// first question), make it (POST, on the first question added), or set the day
// it closes (PATCH `{ closeOn: "2027-03-01" | null }`) — which is what opens it.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  return Response.json(await getEventProposalForm(locals.actor, params.id ?? ""));
});

export const POST: APIRoute = jsonRoute(async ({ params, locals }) => {
  return Response.json(await ensureEventProposalForm(locals.actor, params.id ?? ""));
});

export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: { closeOn?: unknown };
  try {
    body = (await request.json()) as { closeOn?: unknown };
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const closeOn = body.closeOn === null || body.closeOn === "" ? null : typeof body.closeOn === "string" ? body.closeOn : undefined;
  if (closeOn === undefined) return Response.json({ error: "Choose a date." }, { status: 400 });
  return Response.json(await setProposalsCloseOn(locals.actor, params.id ?? "", closeOn));
});
