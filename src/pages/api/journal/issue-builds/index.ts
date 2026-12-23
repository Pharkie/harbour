import type { APIRoute } from "astro";

import { assertSection, jsonRoute } from "../../../../services/authz.js";
import { latestIssueBuild } from "../../../../services/journal-issue-build.js";
import { startIssueBuildFromPdf } from "../../../../services/journal-issue-upload.js";
import { isPipelineConfigured } from "../../../../services/pipeline-client.js";

// Publishing an issue: start a build by uploading the issue PDF.
// docs/journal-pipeline-server.md.
export const prerender = false;

/** An issue is ~6 MB; 100 leaves room for a big one without inviting an upload
 *  that fills the volume. */
const MAX_PDF_BYTES = 100 * 1024 * 1024;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  const build = await latestIssueBuild(locals.actor);
  return Response.json({ build, configured: isPipelineConfigured() });
});

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  // Before the body: `startIssueBuild` asserts the same thing, but not until
  // the 100 MB issue PDF has been buffered.
  assertSection(locals.actor, "journal", "write");
  const form = await request.formData();
  const file = form.get("pdf");
  if (!(file instanceof File)) return Response.json({ error: "Choose the issue PDF." }, { status: 400 });
  if (file.size === 0) return Response.json({ error: "That file is empty." }, { status: 400 });
  if (file.size > MAX_PDF_BYTES) return Response.json({ error: "That file is larger than 100 MB." }, { status: 413 });

  const build = await startIssueBuildFromPdf(locals.actor, { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
  return Response.json({ build });
});
