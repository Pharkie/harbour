import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { latestArchiveBuild, requestArchiveBuild } from "../../../services/journal-archive-build.js";
import { enqueueJournalArchiveBuild } from "../../../services/jobs.js";

// Requesting and polling the journal's FILE archive (~626 MB).
// docs/journal-export.md; the reasoning is in services/journal-archive-build.ts.
//
// POST asks for one and returns immediately — the build itself is a pg-boss job,
// because it is minutes of disk and CPU and must not sit inside a request.
// GET reports the latest build so the panel can show progress without holding a
// connection open.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ locals }) => {
  const build = await requestArchiveBuild(locals.actor);

  if (build.status === "queued") await enqueueJournalArchiveBuild(build.id);

  return new Response(JSON.stringify({ build }), {
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
});

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  const build = await latestArchiveBuild(locals.actor);
  return new Response(JSON.stringify({ build }), {
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
});
