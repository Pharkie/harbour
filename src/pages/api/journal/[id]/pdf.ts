import type { APIRoute } from "astro";

import { articlePdfPlan, replaceArticlePdf } from "../../../../services/article-corrections.js";
import { assertSection, jsonRoute } from "../../../../services/authz.js";

// Replace an article's PDF and leave its web text alone. Multipart; `check`
// answers what the PDF looks like and writes nothing.
export const prerender = false;

const MAX_PDF_BYTES = 100 * 1024 * 1024; // as the rebuild's upload

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  // Before the body: the service asserts the same thing 100 MB later.
  assertSection(locals.actor, "journal", "write");
  const form = await request.formData();
  const file = form.get("pdf");
  if (!(file instanceof File)) return Response.json({ error: "Choose the article PDF." }, { status: 400 });
  if (file.size === 0) return Response.json({ error: "That file is empty." }, { status: 400 });
  if (file.size > MAX_PDF_BYTES) return Response.json({ error: "That file is larger than 100 MB." }, { status: 413 });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const id = params.id ?? "";
  if (form.get("check") === "1") {
    const plan = await articlePdfPlan(locals.actor, id, bytes);
    if (plan.same) return Response.json({ error: "That is the PDF the article has already." }, { status: 400 });
    return Response.json({ plan });
  }
  const done = await replaceArticlePdf(locals.actor, id, bytes, { reason: String(form.get("reason") ?? ""), provenance: "uploaded", expected: String(form.get("expected") ?? "") || undefined });
  return Response.json({ revisionId: done.revisionId });
});
