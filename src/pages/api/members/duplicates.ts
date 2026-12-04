import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../services/authz.js";
import { findDuplicateGroups } from "../../../services/member-merge.js";

// Possible-duplicate member groups (linked by shared email/name). People-read.
export const prerender = false;

export const GET: APIRoute = async ({ locals }) => {
  try {
    return Response.json({ groups: await findDuplicateGroups(locals.actor) });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
