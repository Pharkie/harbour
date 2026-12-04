import type { APIRoute } from "astro";

import { jsonRoute } from "../../../services/authz.js";
import { createIssue, listIssuesForAdmin, listSectionsForAdmin } from "../../../services/journal.js";

// Issues (+ editorial sections) for the admin — the Journal → Issues view and
// the article editor's issue/section dropdowns.
export const prerender = false;

export const GET: APIRoute = jsonRoute(async ({ locals }) => {
  const [issues, sections] = await Promise.all([listIssuesForAdmin(locals.actor), listSectionsForAdmin(locals.actor)]);
  return Response.json({ issues, sections });
});

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  let body: { volume?: unknown; number?: unknown; title?: unknown; publishedDate?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "invalid JSON" }, { status: 400 });
  }
  const volume = Number(body.volume);
  const number = Number(body.number);
  if (!Number.isFinite(volume) || !Number.isFinite(number)) return Response.json({ error: "volume and number are required" }, { status: 400 });
  const issue = await createIssue(locals.actor, {
    volume,
    number,
    title: typeof body.title === "string" ? body.title : "",
    publishedDate: typeof body.publishedDate === "string" ? body.publishedDate : undefined,
  });
  return Response.json({ issue });
});
