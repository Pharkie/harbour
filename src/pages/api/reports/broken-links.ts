import type { APIRoute } from "astro";

import { assertSection, jsonRoute } from "../../../services/authz.js";
import { brokenLinkReport, markLink, rescanContent } from "../../../services/content-links.js";
import { enqueueContentLinkScan } from "../../../services/jobs.js";
import { isLinkMark } from "../../../lib/link-check.js";
import { isUuid } from "../../../lib/site-blocks.js";

// The broken-link report: read it, mark a link, or ask for a fresh check.
//
// 🛑 NOTHING HERE FETCHES ANYTHING. "Check now" enqueues a pg-boss job and
// returns; the scan is minutes of somebody else's servers being asked politely,
// one request per host per second, and a request handler that waited for it
// would hold a connection open for the whole run and time out long before it
// finished. The screen polls the report back instead, and every row carries its
// own "checked" date so a half-finished run reads as one.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ request, locals }) => {
  const url = new URL(request.url);
  const report = await brokenLinkReport(locals.actor, {
    includeSilenced: url.searchParams.get("silenced") === "1",
    includeOk: url.searchParams.get("ok") === "1",
    includeRedirected: url.searchParams.get("redirected") === "1",
  });
  return Response.json(report);
});

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  const body = (await request.json().catch(() => ({}))) as { action?: string; linkId?: string; mark?: string | null };

  if (body.action === "check") {
    // `website:write`, not read: a check is minutes of outbound requests in the
    // Society's name, so it is an action rather than a way of looking at something.
    assertSection(locals.actor, "website", "write");
    // The DB-only passes run HERE and now: re-reading every content table and
    // resolving the internal links is a second's work, so the report is correct
    // about where each link appears before the screen has finished reloading.
    // Only the fetching — minutes of other people's servers, one request per
    // host per second — goes to the queue.
    const scanned = await rescanContent();
    const queued = await enqueueContentLinkScan();
    return Response.json({ queued, ...scanned });
  }

  if (body.action === "mark") {
    // 🛑 THE SHAPE IS CHECKED HERE, not left to Postgres. `content_links.id` is
    // a uuid column, so anything else reaches the driver as
    // `invalid input syntax for type uuid`, which is not a ServiceError and so
    // becomes a 500 HTML error page on a JSON route — a malformed request
    // reported as a broken server, in a log an on-call reader has to triage.
    if (!body.linkId || !isUuid(body.linkId)) return Response.json({ error: "Which link?" }, { status: 400 });
    const raw = body.mark ?? null;
    if (raw !== null && !isLinkMark(raw)) return Response.json({ error: "Unknown mark" }, { status: 400 });
    const mark = await markLink(locals.actor, body.linkId, raw);
    return Response.json({ mark });
  }

  return Response.json({ error: "Unknown action" }, { status: 400 });
});
