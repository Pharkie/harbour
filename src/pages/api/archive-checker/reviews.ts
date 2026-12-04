import type { APIRoute } from "astro";

import { submitReview, type ReviewDecision } from "../../../services/archive-checker.js";
import { errorStatus, ServiceError } from "../../../services/authz.js";

// Submit a review decision: { articleId, decision, comment? }. Members approve /
// report (needs_fix); recheck and deferred are staff-only queue actions.
export const prerender = false;

const DECISIONS = new Set<ReviewDecision>(["approved", "needs_fix", "recheck", "deferred"]);

export const POST: APIRoute = async ({ request, locals }) => {
  let body: { articleId?: unknown; decision?: unknown; comment?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const articleId = typeof body.articleId === "string" ? body.articleId : "";
  const decision = body.decision as ReviewDecision;
  const comment = typeof body.comment === "string" ? body.comment : null;
  if (!articleId || !DECISIONS.has(decision)) return Response.json({ error: "articleId and a valid decision are required" }, { status: 400 });
  try {
    return Response.json({ review: await submitReview(locals.actor, articleId, decision, comment) });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
