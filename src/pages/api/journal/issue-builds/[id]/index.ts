import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../../services/authz.js";
import { issueBuildState } from "../../../../../services/journal-build-view.js";
import { discardIssueBuild } from "../../../../../services/journal-issue-build.js";
import { isPipelineConfigured } from "../../../../../services/pipeline-client.js";

// One build: the row, the contents, and whatever the pipeline has done since.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const { build, toc } = await issueBuildState(locals.actor, params.id!);
  return Response.json({ build, toc, configured: isPipelineConfigured() });
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  const build = await discardIssueBuild(locals.actor, params.id!);
  return Response.json({ build });
});
