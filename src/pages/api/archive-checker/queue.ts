import type { APIRoute } from "astro";

import { problemQueue } from "../../../services/archive-checker.js";
import { errorStatus, ServiceError } from "../../../services/authz.js";

// Staff problem queue: articles whose latest review is needs_fix / deferred.
export const prerender = false;

export const GET: APIRoute = async ({ locals }) => {
  try {
    return Response.json({ queue: await problemQueue(locals.actor) });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
