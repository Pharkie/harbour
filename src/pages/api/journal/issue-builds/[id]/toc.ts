import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { getIssueBuild, snapshotToc } from "../../../../../services/journal-issue-build.js";
import { writeToc } from "../../../../../services/pipeline-client.js";

// The contents the office confirmed. Validated by the pipeline's own
// validate_toc.py, never by a second copy of those rules in TypeScript.
export const prerender = false;

export const PUT: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const id = params.id!;
  await getIssueBuild(locals.actor, id); // authorises, and 404s for a bad id

  let toc: unknown;
  try {
    toc = await request.json();
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }

  // The FILE is what the stages read, so it is written first; the row's copy is
  // the record, and a snapshot of contents that were rejected would be a lie.
  await writeToc(id, toc);
  await snapshotToc(id, toc);
  return Response.json({ ok: true });
});
