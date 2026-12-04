import type { APIRoute } from "astro";

import { liveRebuildFor, startArticleRebuild } from "../../../../../services/article-rebuild.js";
import { assertSection, jsonRoute } from "../../../../../services/authz.js";
import { isPipelineConfigured } from "../../../../../services/pipeline-client.js";

// Add or replace one article from a PDF. The upload; the review and the confirm
// are the sibling routes.
export const prerender = false;

/**
 * Is a build running for this article, and can one be started at all?
 *
 * 🛑 THE PANEL CANNOT ASK THE PLAN ROUTE THIS. Adding an article PDF-first
 * navigates to the article WHILE its build runs, so the panel has to find that
 * out on mount — and the plan route answers a 404 when there is no build, which
 * is indistinguishable from a real failure once it has been through fetch.
 * Asking a question that has a plain answer beats reading tea leaves in an error
 * message.
 *
 * `configured` is here for the same reason it is on the issue-builds route: with
 * no pipeline on the deployment there is nothing to upload a PDF to, and saying
 * so beats a 400 from three layers down when somebody presses the button.
 */
export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const build = await liveRebuildFor(locals.actor, params.id!);
  return Response.json({ active: Boolean(build), configured: isPipelineConfigured() });
});

// Same ceiling as an issue, though an article is a fraction of one — a single
// number to reason about beats two.
const MAX_PDF_BYTES = 100 * 1024 * 1024;

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  // Before the body: `startArticleRebuild` asserts the same thing 100 MB later.
  assertSection(locals.actor, "journal", "write");
  const form = await request.formData();
  const file = form.get("pdf");
  if (!(file instanceof File)) return Response.json({ error: "Choose the article PDF." }, { status: 400 });
  if (file.size === 0) return Response.json({ error: "That file is empty." }, { status: 400 });
  if (file.size > MAX_PDF_BYTES) return Response.json({ error: "That file is larger than 100 MB." }, { status: 413 });

  const build = await startArticleRebuild(locals.actor, params.id!, {
    name: file.name,
    bytes: new Uint8Array(await file.arrayBuffer()),
  });
  return Response.json({ build });
});
