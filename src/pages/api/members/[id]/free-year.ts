import type { APIRoute } from "astro";

import { approveFreeYear, declineFreeYear, reviewApplication } from "../../../../services/free-year.js";
import { jsonRoute, ServiceError } from "../../../../services/authz.js";

// A free first year, approved or declined by the membership secretary.
//
// 🛑 ONE ROUTE, TWO OUTCOMES, and `decision` is required with no default — the
// same reasoning the tier-change route gives for "correction" vs "change". These
// two do opposite things to a person's membership, and a body that forgot to say
// which must be refused rather than guessed at.
//
// `people:write`, so the superadmin and the Membership secretary (docs/roles.md,
// "Approving a free first year"). Asserted in the service, not here.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  // Membership read, in the service: a role that reads a person's membership
  // sees the application without being able to decide it.
  return Response.json({ review: await reviewApplication(locals.actor, params.id ?? "") });
});

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const id = params.id ?? "";
  let body: { decision?: string; reason?: string } = {};
  try {
    body = await request.json();
  } catch {
    throw new ServiceError("invalid", "Expected a JSON body.");
  }

  if (body.decision === "approve") {
    return Response.json({ application: await approveFreeYear(locals.actor, id) });
  }
  if (body.decision === "decline") {
    await declineFreeYear(locals.actor, id, body.reason ?? "");
    return Response.json({ ok: true });
  }
  throw new ServiceError("invalid", 'Say whether this is an "approve" or a "decline".');
});
