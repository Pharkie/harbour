import type { APIRoute } from "astro";

import { addArticleFromPdf } from "../../../services/article-rebuild.js";
import { assertSection, jsonRoute } from "../../../services/authz.js";

/**
 * Add an article to an issue by uploading its PDF.
 *
 * 🛑 ONE REQUEST, NOT TWO. Creating the record and starting the build are a
 * single call because a record without a build is the junk row this whole flow
 * exists to abolish — and the build has an everyday reason to fail, the global
 * one-at-a-time lock it shares with whole-issue builds. `addArticleFromPdf`
 * checks everything it can before writing anything and undoes the record if the
 * build will not start.
 *
 * The review and the confirm are then the ordinary rebuild routes under
 * `[id]/rebuild/` — an addition and a correction are the same machinery from
 * here on, which is the point.
 */
export const prerender = false;

// Same ceiling as an issue and as a rebuild. One number to reason about.
const MAX_PDF_BYTES = 100 * 1024 * 1024;

export const POST: APIRoute = jsonRoute(async ({ request, locals }) => {
  // 🛑 BEFORE THE BODY, NOT AFTER IT. `addArticleFromPdf` asserts the same thing
  // and still does — but it cannot be reached until 100 MB has been buffered
  // out of the request, so without this line the refusal costs as much as the
  // upload. Session-answerable, so nothing here needs the form to decide it.
  assertSection(locals.actor, "journal", "write");
  const form = await request.formData();
  const file = form.get("pdf");
  if (!(file instanceof File)) return Response.json({ error: "Choose the article PDF." }, { status: 400 });
  if (file.size === 0) return Response.json({ error: "That file is empty." }, { status: 400 });
  if (file.size > MAX_PDF_BYTES) return Response.json({ error: "That file is larger than 100 MB." }, { status: 413 });

  const issueId = form.get("issueId");
  if (typeof issueId !== "string" || !issueId) return Response.json({ error: "Choose the issue it belongs to." }, { status: 400 });
  const sectionId = form.get("sectionId");

  const result = await addArticleFromPdf(locals.actor, {
    issueId,
    sectionId: typeof sectionId === "string" && sectionId ? sectionId : undefined,
    file: { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) },
  });
  return Response.json(result);
});
