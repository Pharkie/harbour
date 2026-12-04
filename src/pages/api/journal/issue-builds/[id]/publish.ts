import { join } from "node:path";

import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { depositPublishedIssue } from "../../../../../services/doi.js";
import { importIssue, readIssueFolder } from "../../../../../services/journal-import.js";
import { getIssueBuild, markPublished, snapshotToc } from "../../../../../services/journal-issue-build.js";
import { issueUploadFindings } from "../../../../../services/journal-upload-checks.js";
import { buildWorkDir, readToc } from "../../../../../services/pipeline-client.js";

// The last step: read the finished folder and publish the issue.
//
// 🛑 NOTHING NEW HAPPENS HERE. `readIssueFolder` and `importIssue` are the same
// functions `scripts/ops/import-issue.ts` uses, reading the same folder shape
// off a shared volume. That is the whole reason the design puts the work on a
// volume both containers mount: the importer is unchanged, so the screen
// cannot drift from the script.
export const prerender = false;

/** GET is the dry run — the plan and every warning, before anything is written. */
export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const build = await getIssueBuild(locals.actor, params.id!);
  if (!build.volume) return Response.json({ error: "The contents have not been read yet." }, { status: 409 });
  const plan = await readIssueFolder(join(buildWorkDir(build.id), "output", build.volume));
  // The integrity sweep's per-article checks, as candidates beside the warnings.
  const findings = await issueUploadFindings(plan);
  return Response.json({
    plan: {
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
    },
  });
});

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const build = await getIssueBuild(locals.actor, params.id!);
  if (!build.volume) return Response.json({ error: "The contents have not been read yet." }, { status: 409 });

  let body: { editors?: unknown; adopt?: unknown } = {};
  try {
    body = await request.json();
  } catch {
    // Publishing with no options is legitimate; an empty body is not an error.
  }

  const plan = await readIssueFolder(join(buildWorkDir(build.id), "output", build.volume));
  const result = await importIssue(locals.actor, plan, {
    editors: typeof body.editors === "string" ? body.editors : null,
    adopt: body.adopt === true,
  });

  // The contents as published, kept so the record outlives the working folder.
  await snapshotToc(build.id, await readToc(build.id).catch(() => null));
  const updated = await markPublished(locals.actor, build.id, result.issueId);
  // Every DOI in the issue goes to Crossref in the background; a deposit that
  // fails shows on the issue's articles and never undoes the publish.
  await depositPublishedIssue(locals.actor, result.issueId);
  return Response.json({ build: updated, result });
});
