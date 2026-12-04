import type { APIRoute } from "astro";

import { reviewSubmission, type ReviewDecision } from "../../../../services/accreditation.js";
import { jsonRoute } from "../../../../services/authz.js";

// Registration Officer reviews a submission: approve or query, the two
// decisions the admin screen offers. Records the decision + the templated
// member email. Officer (or admin) only.
export const prerender = false;

const DECISIONS: readonly ReviewDecision[] = ["approved", "queried"];

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as { decision?: unknown; note?: string };
  const decision = DECISIONS.find((d) => d === body.decision);
  if (!decision) return Response.json({ error: "decision must be approved or queried" }, { status: 400 });
  const result = await reviewSubmission(locals.actor, params.id ?? "", decision, body.note ?? null);
  if (!result) return Response.json({ error: "not found or invalid decision" }, { status: 400 });
  return Response.json(result);
});
