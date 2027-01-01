import type { APIRoute } from "astro";

import { setReferenceKind } from "../../../../services/article-corrections.js";
import { jsonRoute } from "../../../../services/authz.js";

// The kind of one of an article's references, apart from the article's save:
// the save deposits the DOI with Crossref again, and this never does.
export const prerender = false;

export const PUT: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  const body = (await request.json().catch(() => null)) as { referenceId?: unknown; kind?: unknown; expected?: string | null } | null;
  if (typeof body?.referenceId !== "string" || body.expected === undefined) return Response.json({ error: "Couldn’t save the reference." }, { status: 400 });
  const done = await setReferenceKind(locals.actor, params.id ?? "", body.referenceId, body.kind, { expected: body.expected });
  return Response.json({ reference: done.reference, doiStatus: done.doiStatus, oldOnJournalSite: done.published && done.reshown });
});
