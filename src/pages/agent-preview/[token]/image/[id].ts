import type { APIRoute } from "astro";

import { contentDisposition } from "../../../../lib/content-disposition.js";
import { largeAddress, PICTURE_MAX_BYTES } from "../../../../lib/large-pictures.js";
import { isUuid } from "../../../../lib/site-blocks.js";
import { previewImage } from "../../../../services/agent-links.js";

// A picture on a key's preview link's page (services/agent-links.ts,
// `previewImage`): only one that page shows, never a members-only one, for as
// long as the link lasts. The token is the authority, so it passes the
// Signed-in only gate as the preview does (lib/site-offline.ts).
export const prerender = false;

export const GET: APIRoute = async ({ params, url, redirect }) => {
  if (!isUuid(params.id)) return new Response("Not found", { status: 404 });
  const found = await previewImage(params.token ?? "", params.id!);
  if (!found) return new Response("Not found", { status: 404 });
  const large = largeAddress(url, `/agent-preview/${encodeURIComponent(params.token ?? "")}/image/${params.id}`, found.bytes.byteLength, PICTURE_MAX_BYTES);
  if (large) return redirect(large, 302);
  return new Response(found.bytes as unknown as BodyInit, {
    headers: {
      "content-type": found.contentType,
      "x-content-type-options": "nosniff",
      "content-disposition": contentDisposition("inline", found.filename),
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
    },
  });
};
