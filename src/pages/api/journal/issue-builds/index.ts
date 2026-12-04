import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import type { APIRoute } from "astro";

import { assertSection, jsonRoute } from "../../../../services/authz.js";
import { discardIssueBuild, latestIssueBuild, markDeriving, startIssueBuild } from "../../../../services/journal-issue-build.js";
import { buildWorkDir, isPipelineConfigured, prepareBuild, startStage } from "../../../../services/pipeline-client.js";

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

  // The row first: it enforces one-at-a-time and gives us the id the working
  // directory is named for, so a directory on the box traces back to a row.
  const build = await startIssueBuild(locals.actor, { sourceFilename: file.name });

  // The pipeline creates the directory, not us — see prepareBuild().
  // 🛑 EVERYTHING AFTER THE ROW EXISTS MUST CLEAN UP AFTER ITSELF. The row is
  // what enforces one-at-a-time, so a build that dies between "row created" and
  // "PDF written" would leave an `uploaded` row that blocks EVERY future upload
  // with "Another issue is being published", for ever, with nothing on screen
  // to discard.
  try {
    await prepareBuild(build.id);

  // 🛑 basename(), because `file.name` IS ATTACKER-CONTROLLED. A multipart part
  // named "../../../../app/dist/server/entry.mjs" is returned verbatim by both
  // Bun's and Node's parsers, and join() resolves the traversal — so without
  // this, any staff account holding journal:write could write up to 100 MB of
  // chosen bytes anywhere this container can reach, including its own bundle
  // and the public galley store. startIssueBuild's `.pdf` check does not help,
  // since "../../x.pdf" passes it.
    const safeName = basename(file.name).replace(/^\.+/, "") || "issue.pdf";
    const dir = join(buildWorkDir(build.id), "input");
    await writeFile(join(dir, safeName), Buffer.from(await file.arrayBuffer()));

    // Read the contents straight away: it is quick, and the office has nothing
    // to look at until it has run.
    await startStage(build.id, "derive");
    await markDeriving(build.id);
  } catch (e) {
    await discardIssueBuild(locals.actor, build.id).catch(() => {});
    throw e;
  }
  return Response.json({ build });
});
