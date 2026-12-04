import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../services/authz.js";
import { mergeMembers } from "../../../services/member-merge.js";

// Merge one member into another (re-points all references, soft-deletes the
// merged record). People-write. Body: { survivorId, mergedId, copyColumns? }.
export const prerender = false;

export const POST: APIRoute = async ({ request, locals }) => {
  let body: { survivorId?: string; mergedId?: string; copyColumns?: string[] };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  try {
    await mergeMembers(locals.actor, body.survivorId ?? "", body.mergedId ?? "", Array.isArray(body.copyColumns) ? body.copyColumns : []);
    return Response.json({ ok: true });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
