import type { APIRoute } from "astro";


import { listSubmissionsForReview } from "../../../services/accreditation.js";
import { jsonRoute } from "../../../services/authz.js";

// The Registration Officer's review queue — every submitted/confirmed renewal
// awaiting a decision, with its readiness checklist. Officer/admin only.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  const items = await listSubmissionsForReview(locals.actor);
  return Response.json({ items });
});
