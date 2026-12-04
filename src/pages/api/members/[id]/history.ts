import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../../services/authz.js";
import { getMemberHistory } from "../../../../services/members.js";

// A member's ONE history ledger, newest first, every row carrying its kind so the
// record can filter it with chips instead of splitting it into lists (§82).
// Admin-only (people:read); the Record-changes rows need people:write and the
// service leaves them out for anyone without it.
export const prerender = false;

export const GET: APIRoute = async ({ params, locals }) => {
  try {
    return Response.json({ history: await getMemberHistory(locals.actor, params.id ?? "") });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
