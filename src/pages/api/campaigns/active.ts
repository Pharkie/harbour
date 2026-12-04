import type { APIRoute } from "astro";

import { errorStatus, ServiceError } from "../../../services/authz.js";
import { activeSends } from "../../../services/campaigns.js";

/**
 * Every send the office might be watching: running, counting down, paused, or
 * finished in the last minute. GET → `{ sends: ActiveSend[] }`.
 *
 * 🛑 POLLED EVERY TWO SECONDS by the header widget, so it is ONE grouped query
 * over the recipient rows and nothing else. Anything added here is added to a
 * request that runs 1,800 times an hour while a send is in flight.
 *
 * `no-store`: a cached progress bar is a progress bar that has stopped.
 */
export const prerender = false;

export const GET: APIRoute = async ({ locals }) => {
  try {
    const sends = await activeSends(locals.actor);
    return Response.json({ sends }, { headers: { "cache-control": "no-store" } });
  } catch (err) {
    if (err instanceof ServiceError) return Response.json({ error: err.message }, { status: errorStatus(err.code) });
    throw err;
  }
};
