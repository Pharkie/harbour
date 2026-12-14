import type { APIRoute } from "astro";

import { UNPUBLISHED_CACHE_CONTROL } from "../../../../lib/unpublished-cache.js";
import { jsonRoute } from "../../../../services/authz.js";
import { deleteGalley, getGalleyForDownload } from "../../../../services/galleys.js";
import { hasReadAccess } from "../../../../services/journal.js";
import { purchaseGrantsFrom } from "../../../../services/purchase-grant.js";
import { getObject } from "../../../../services/storage.js";
import { contentDisposition, type Disposition } from "../../../../lib/content-disposition.js";

// Download a galley by id (public, gated by the article's access: open → anyone,
// paywall → members). DELETE removes it (staff only).
export const prerender = false;

const DISPOSITION: Record<string, Disposition> = { pdf: "inline", jats: "attachment", html: "inline" };

/**
 * 🛑 THE HTML GALLEY MUST DECLARE ITS CHARSET IN THE HEADER, because the
 * document does not. The sanitiser (src/lib/html-sanitize.ts) allows none of
 * `html`, `head` or `meta`, so a stored galley is a FRAGMENT with no
 * declaration anywhere, and the stored mime is the bare string "text/html"
 * (services/galleys.ts). Without this the response carries no charset at all
 * and the browser falls back to its locale default — mojibake through every
 * en dash, curly quote and accented author name in the full text.
 *
 * The bytes are UTF-8 by construction: `sanitizeArticleHtmlBytes` returns
 * `TextEncoder` output. So the header can state it as fact.
 *
 * Only `html` needs it. A JATS galley carries its own `<?xml … encoding="UTF-8"?>`
 * and is stored unsanitised; a PDF is binary.
 */
const withCharset = (mime: string, format: string): string =>
  format === "html" && !/;\s*charset=/i.test(mime) ? `${mime}; charset=utf-8` : mime;

/**
 * An HTML galley is read in the browser, on Harbour's own origin, and an API
 * response gets no script rule from Astro (middleware.ts adds only EXTRA_CSP).
 * So the response forbids script itself, and the sanitiser is not the only
 * thing in front of it: nothing loads but the galley's own embedded (`data:`)
 * pictures, never one from another site, and `sandbox` gives the
 * page an opaque origin with no script, forms or session. Links still open;
 * `allow-popups-to-escape-sandbox` lets a DOI link in a new tab load normally.
 * The middleware appends frame-ancestors, base-uri, form-action and object-src.
 *
 * Only html: Chrome will not show a sandboxed PDF, and the Archive Checker
 * frames one.
 */
const HTML_GALLEY_CSP = "default-src 'none'; img-src data:; sandbox allow-popups allow-popups-to-escape-sandbox";

export const GET: APIRoute = async ({ params, locals, cookies, redirect }) => {
  const g = await getGalleyForDownload(params.id ?? "", locals.actor);
  if (!g) return new Response("Not found", { status: 404 });
  if (g.access === "paywall" && !(await hasReadAccess(locals.actor, g.articleId, g.issueId, purchaseGrantsFrom(cookies)))) {
    // Never dead-end on raw API text: the article's gate explains the options.
    return redirect(`/journal/${g.slug}`, 303);
  }
  const body = await getObject(g.fileKey);
  if (!body) return new Response("File unavailable", { status: 404 });
  // Serving the file counts nothing: a download counts from the article page's
  // beacon, so a direct fetch of this address is not one (docs/journal-stats.md).
  const ext = g.format === "jats" ? "xml" : g.format;
  // Cast: TS 5.7's Uint8Array<ArrayBufferLike> isn't structurally BodyInit, but it is at runtime.
  return new Response(body as unknown as BodyInit, {
    headers: {
      "content-type": withCharset(g.mime, g.format),
      "content-disposition": contentDisposition(DISPOSITION[g.format] ?? "attachment", `${g.slug}.${ext}`),
      "cache-control": g.published ? "private, max-age=300" : UNPUBLISHED_CACHE_CONTROL,
      "x-content-type-options": "nosniff",
      ...(g.format === "html" ? { "content-security-policy": HTML_GALLEY_CSP } : {}),
    },
  });
};

export const DELETE: APIRoute = jsonRoute(async ({ params, locals }) => {
  await deleteGalley(locals.actor, params.id ?? "");
  return Response.json({ ok: true });
});
