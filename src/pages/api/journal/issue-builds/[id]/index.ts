import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import {
  discardIssueBuild,
  getIssueBuild,
  recordStageResult,
  type BuildStage,
} from "../../../../../services/journal-issue-build.js";
import { buildStatus, isPipelineConfigured, readToc } from "../../../../../services/pipeline-client.js";

// One build: the row, the contents, and whatever the pipeline has done since.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const id = params.id!;
  let build = await getIssueBuild(locals.actor, id);

  // 🛑 RECONCILE, don't just report. The pipeline runs stages in its own
  // container and cannot write to Harbour's database — that separation is the
  // point of the design — so a stage that finished since the last poll is only
  // visible here. Reading the status is what moves the row on; a screen that
  // merely displayed the row would sit on "building" forever.
  let toc: unknown = null;
  if (isPipelineConfigured()) {
    try {
      const status = await buildStatus(id);

      // 🛑 RECORD ONLY WHAT FINISHED SINCE WE LAST WROTE, never by comparing the
      // stage name against `build.stage` (a variable this loop REASSIGNS). On a
      // 2-second poll that re-records every finished stage: the log grows by a
      // copy of every stage's output each time, and re-recording `derive` sets
      // the status back to `awaiting_review`, so the screen never advances.
      //
      // `finishedAt` against `updatedAt` is monotonic and needs no new column:
      // every recordStageResult stamps updatedAt, so anything that finished
      // before it has already been taken. Both clocks are the same box.
      const stages = Object.entries(status.stages ?? {})
        .filter(([, r]) => r.state !== "running" && r.finishedAt)
        .sort((a, b) => String(a[1].finishedAt).localeCompare(String(b[1].finishedAt)));

      for (const [stage, result] of stages) {
        if (new Date(result.finishedAt!).getTime() <= build.updatedAt.getTime()) continue;
        build = await recordStageResult(id, stage as BuildStage, {
          ok: result.state === "ok",
          log: result.log ?? "",
          error: result.state === "ok" ? null : `The ${stage} stage failed.`,
          volume: status.volume ?? null,
        });
      }
      toc = await readToc(id);
    } catch {
      // A pipeline that is down must not make the build unreadable: the row is
      // the state of record, and the office still needs to see the log of what
      // happened before it went away.
    }
  }

  return Response.json({ build, toc, configured: isPipelineConfigured() });
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  const build = await discardIssueBuild(locals.actor, params.id!);
  return Response.json({ build });
});
