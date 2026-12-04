import type { APIRoute } from "astro";

import { listForChecker } from "../../../services/archive-checker.js";
import { errorStatus, ServiceError } from "../../../services/authz.js";

// The Archive Checker's worklist: every published article + review state.
// Gated to active members/staff (the checker shows paywalled bodies).
export const prerender = false;

export const GET: APIRoute = async ({ locals }) => {
  try {
    return Response.json({ articles: await listForChecker(locals.actor) });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
