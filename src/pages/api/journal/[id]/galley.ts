import type { APIRoute } from "astro";

import { assertSection, jsonRoute } from "../../../../services/authz.js";
import { overrideHtmlGalley } from "../../../../services/galleys.js";

/**
 * Replace an article's full text by hand — multipart, staff only. The multipart
 * Origin check passes via our middleware (same-origin SPA upload).
 *
 * 🛑 HTML ONLY. Uploading only the PDF would give the reader a new PDF beside
 * the old full text, with nothing on screen saying they disagree: the PDF is
 * the source and the rebuild is the only way to change it, and the JATS is
 * machine metadata derived from the same file. The full text is the one
 * rendition an office has a real reason to correct by hand — a mangled table,
 * a Greek character the extractor lost.
 */
export const prerender = false;

const MAX_BYTES = 50 * 1024 * 1024; // 50 MB

export const POST: APIRoute = jsonRoute(async ({ params, request, locals }) => {
  // Before the body: `overrideHtmlGalley` asserts the same thing, but only once
  // 50 MB has been read out of the request.
  assertSection(locals.actor, "journal", "write");
  const form = await request.formData();
  const file = form.get("file");
  const format = String(form.get("format") ?? "html");
  if (!(file instanceof File)) return Response.json({ error: "No file provided" }, { status: 400 });
  if (format !== "html") {
    return Response.json(
      { error: "Only the full text can be uploaded. The PDF is the source of the PDF and JATS renditions — replace it under “Replace the article”." },
      { status: 400 },
    );
  }
  if (file.size > MAX_BYTES) return Response.json({ error: "File too large (max 50 MB)" }, { status: 413 });
  const bytes = new Uint8Array(await file.arrayBuffer());
  const r = await overrideHtmlGalley(locals.actor, params.id ?? "", bytes);
  return Response.json(r, { status: r.ok ? 200 : 400 });
});
