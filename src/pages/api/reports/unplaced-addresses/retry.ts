import type { APIRoute } from "astro";

import { assertCan, jsonRoute } from "../../../../services/authz.js";
import { retryHomePlacement } from "../../../../services/home-address.js";
import { enqueuePlacementRetry, placementRetryState } from "../../../../services/jobs.js";
import { isUuid } from "../../../../lib/site-blocks.js";

// The two Retry controls on "Addresses that could not be placed", and the
// poll that follows the big one.
//
// ONE member is looked up in the request: a single postcode or town is one
// answer from a provider, bounded by its own timeout, and the row can say what
// happened as soon as the button releases. ALL of them is a pg-boss job
// (services/jobs.ts) — Nominatim is asked one address a second, so a
// register's worth is minutes and a request that waited for it would time out
// long before it finished. The screen polls `GET ?job=<id>` until the job is
// done and reloads the table.
//
// A nested path rather than `/api/reports/unplaced-addresses`, which is the
// generic `[key].ts` route serving the table and its CSV; a static file of that
// name beside the dynamic one would shadow it.
//
// Home address and phone to EDIT, not read: a lookup rewrites the record's
// placement, and is a request to somebody else's service in the Society's
// name. The poll reads what the report reads (#817).
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  assertCan(locals.actor, "person.contact", "edit");
  const body = (await request.json().catch(() => ({}))) as { memberId?: unknown; all?: unknown };

  if (typeof body.memberId === "string") {
    // The shape is checked here so a malformed id is a 400, not a driver
    // error dressed as a 500 (the same reason broken-links.ts checks it).
    if (!isUuid(body.memberId)) return Response.json({ error: "Which person?" }, { status: 400 });
    const placement = await retryHomePlacement(locals.actor, body.memberId);
    return Response.json({ placed: placement.latitude != null, failure: placement.placedFailure });
  }

  if (body.all === true) {
    // A press while a sweep is queued or running joins it (`queued: false`)
    // and polls that run's id, so the table reloads when the first run ends.
    const run = await enqueuePlacementRetry();
    return Response.json({ jobId: run?.jobId ?? null, queued: run?.queued ?? false });
  }

  return Response.json({ error: "Which address?" }, { status: 400 });
});

export const GET: APIRoute = jsonRoute(async ({ url, locals }) => {
  assertCan(locals.actor, "person.contact", "read");
  const job = url.searchParams.get("job") ?? "";
  // The shape is checked for the same reason the POST checks `memberId`: a
  // pg-boss job id is a uuid and so is the column, so `?job=abc` would reach
  // the driver and come back a 500 carrying a Postgres error message.
  if (!job || !isUuid(job)) return Response.json({ error: "Which job?" }, { status: 400 });
  return Response.json({ state: await placementRetryState(job) });
});
