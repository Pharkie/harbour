import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../../services/authz.js";
import { assertSection } from "../../../../../../services/authz.js";
import { BUILD_STAGES, getIssueBuild, markBuilding, recordStageResult, type BuildStage } from "../../../../../../services/journal-issue-build.js";
import { startStage } from "../../../../../../services/pipeline-client.js";

// Run one stage. Returns as soon as the pipeline has accepted it; the screen
// polls the build for what happened.
export const prerender = false;

export const POST: APIRoute = jsonRoute(async ({ params, locals }) => {
  assertSection(locals.actor, "journal", "write");
  const stage = params.stage as BuildStage;
  if (!BUILD_STAGES.includes(stage)) return Response.json({ error: `Unknown stage: ${stage}` }, { status: 404 });
  const build = await getIssueBuild(locals.actor, params.id!);
  // Record that it is running BEFORE handing it over. The pipeline accepts and
  // 202s immediately, and the wizard only polls a build whose status is
  // deriving/building/uploaded — so without this the screen never moves off the
  // contents table and the stage appears not to have started.
  await markBuilding(build.id, stage);
  try {
    await startStage(build.id, stage);
  } catch (err) {
    // The pipeline never accepted the stage, so no result will ever arrive.
    // Left as "building", the row wedges: the one-at-a-time rule honours it
    // and the wizard polls forever. Fail it so the screen says so.
    await recordStageResult(build.id, stage, {
      ok: false,
      log: "",
      error: err instanceof Error ? `The pipeline did not accept the stage: ${err.message}` : "The pipeline did not accept the stage.",
    });
    throw err;
  }
  return Response.json({ ok: true, stage });
});
