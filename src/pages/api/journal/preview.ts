import type { APIRoute } from "astro";

import { isStaff } from "../../../services/authz.js";
import { articlePreviewHtml, type ArticlePreviewInput } from "../../../services/article-preview.js";

// Render the editor's current article content in the journal reading frame, so
// ArticleDetail can show a live preview (mirrors /api/campaigns/preview). Pure
// echo of the posted draft — staff only. Returns the preview HTML string.
export const prerender = false;

export const POST: APIRoute = async ({ locals, request }) => {
  if (!isStaff(locals.actor)) return Response.json({ error: "forbidden" }, { status: 403 });
  const b = (await request.json().catch(() => ({}))) as Partial<ArticlePreviewInput>;
  const html = articlePreviewHtml({
    title: String(b.title ?? ""),
    subtitle: b.subtitle ?? null,
    abstract: b.abstract ?? null,
    bodyHtml: b.bodyHtml ?? null,
    byline: b.byline ?? null,
    reviewedWork: b.reviewedWork ?? null,
  });
  return Response.json({ html });
};
