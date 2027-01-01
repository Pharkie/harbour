import type { APIRoute } from "astro";

import { UNPUBLISHED_CACHE_CONTROL } from "../../../../../lib/unpublished-cache.js";
import { getIssuePdf, hasReadAccess } from "../../../../../services/journal.js";
import { purchaseGrantsFrom } from "../../../../../services/purchase-grant.js";
import { streamObject } from "../../../../../services/storage.js";
import { contentDisposition } from "../../../../../lib/content-disposition.js";

// Full-issue PDF download. Member-gated: the bundle contains paywalled articles,
// so it follows the paywall-galley rule (included for members).
export const prerender = false;

export const GET: APIRoute = async ({ params, locals, cookies, redirect }) => {
  const pdf = await getIssuePdf(params.id ?? "", locals.actor);
  if (!pdf) return new Response("Not found", { status: 404 });
  if (!(await hasReadAccess(locals.actor, null, params.id ?? "", purchaseGrantsFrom(cookies)))) {
    // Never dead-end on raw API text: the issue page carries the sign-in /
    // buy affordances and explains the lock.
    return redirect(`/journal/issues/${pdf.slug}?locked=pdf`, 303);
  }
  const stored = await streamObject(pdf.key);
  if (!stored) return new Response("File unavailable", { status: 404 });
  // Serving the file counts nothing: the issue page's beacon counts the
  // download, so a direct fetch of this address is not one (docs/journal-stats.md).
  return new Response(stored.body, {
    headers: {
      "content-length": String(stored.size),
      "content-type": "application/pdf",
      "content-disposition": contentDisposition("inline", pdf.filename),
      "cache-control": pdf.published ? "private, max-age=300" : UNPUBLISHED_CACHE_CONTROL,
    },
  });
};
