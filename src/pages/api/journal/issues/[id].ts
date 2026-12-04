import type { APIRoute } from "astro";

import { jsonRoute } from "../../../../services/authz.js";
import { depositIssue } from "../../../../services/doi.js";
import { deleteIssue, getIssueForAdmin, updateIssue, type IssueUpdate } from "../../../../services/journal.js";

// One journal issue: GET detail (metadata + its articles), PATCH metadata,
// DELETE (detaches articles, doesn't delete them). Admin-only. A save queues the
// issue's own DOI for re-deposit when it has one.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ params, locals }) => {
  const issue = await getIssueForAdmin(locals.actor, params.id ?? "");
  if (!issue) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ issue });
});

export const PATCH: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const input: IssueUpdate = {};
  if (body.volume !== undefined) input.volume = body.volume === null || body.volume === "" ? null : Number(body.volume);
  if (body.number !== undefined) input.number = body.number === null || body.number === "" ? null : Number(body.number);
  if (typeof body.title === "string") input.title = body.title;
  if (typeof body.editors === "string") input.editors = body.editors;
  if (typeof body.publishedDate === "string") input.publishedDate = body.publishedDate;
  if (typeof body.submissionsCloseDate === "string") input.submissionsCloseDate = body.submissionsCloseDate;
  const issue = await updateIssue(locals.actor, params.id ?? "", input);
  if (!issue) return Response.json({ error: "not found" }, { status: 404 });
  await depositIssue(locals.actor, issue.id);
  return Response.json({ issue });
});

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  const ok = await deleteIssue(locals.actor, params.id ?? "");
  if (!ok) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ ok: true });
});
