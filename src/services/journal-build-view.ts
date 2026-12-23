import { join } from "node:path";

import { issueUploadFindings } from "./journal-upload-checks.js";
import { readIssueFolder } from "./journal-import.js";
import { getIssueBuild, recordStageResult, type BuildStage, type IssueBuild } from "./journal-issue-build.js";
import { buildStatus, buildWorkDir, isPipelineConfigured, readToc } from "./pipeline-client.js";
import type { Actor } from "./authz.js";

// AN ISSUE BUILD AS ITS SCREEN READS IT, for the screen's routes and for a
// key's `journal_build` tool alike, so both are told the same things.

/** The build brought up to date with the pipeline, and its contents. */
export async function issueBuildState(actor: Actor, id: string): Promise<{ build: IssueBuild; toc: unknown }> {
  let build = await getIssueBuild(actor, id);

  let toc: unknown = null;
  if (isPipelineConfigured()) {
    try {
      const status = await buildStatus(id);

      // 🛑 SYNC ONLY WHAT IS NEW. This read is polled, so re-recording every
      // stage each time appends the same stderr to the log for ever — and a
      // log that triples per poll is a log nobody can read. `finishedAt`
      // against the row's own `updatedAt` is what makes it idempotent without
      // a column to remember what has been seen.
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
      // 🛑 An unreachable pipeline must not take the screen down. The stored
      // status is still true — it just will not move — and saying so is better
      // than a 500 on a page whose whole purpose is to report progress.
    }
  }

  return { build, toc };
}

/** The dry run: the plan and every warning, before anything is written. Null
 *  while the contents have not been read. */
export async function issueBuildPlan(actor: Actor, id: string) {
  const build = await getIssueBuild(actor, id);
  if (!build.volume) return null;
  const plan = await readIssueFolder(join(buildWorkDir(build.id), "output", build.volume));
  // The integrity sweep's per-article checks, as candidates beside the warnings.
  const findings = await issueUploadFindings(plan);
  return {
    volume: plan.volume,
    number: plan.number,
    publishedAt: plan.publishedAt,
    warnings: plan.warnings,
    // The title comes from the JATS, which is the archival record; tocTitle
    // is kept beside it because a disagreement between the two is exactly
    // what the office is here to catch.
    articles: plan.articles.map((a) => ({
      order: a.order,
      title: a.jats.title,
      tocTitle: a.tocTitle,
      // `name` is the pipeline's own byline formatting — no need to rebuild it.
      authors: a.jats.authors.map((x) => x.name).join(", "),
      section: a.section,
      warnings: a.warnings,
      findings: findings.get(a.order) ?? [],
    })),
  };
}
