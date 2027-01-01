import type { APIRoute } from "astro";

import { largeAddress, PICTURE_MAX_BYTES } from "../../../../../lib/large-pictures.js";
import { UNPUBLISHED_CACHE_CONTROL } from "../../../../../lib/unpublished-cache.js";
import { getIssueCover } from "../../../../../services/journal.js";
import { getObject } from "../../../../../services/storage.js";

// Issue cover image (public — covers aren't gated; the archive page shows them
// to everyone). Bytes come from object storage via the issue's coverImageKey.
export const prerender = false;

const MIME: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };

export const GET: APIRoute = async ({ params, locals, url, redirect }) => {
  const cover = await getIssueCover(params.id ?? "", locals.actor);
  if (!cover) return new Response("Not found", { status: 404 });
  const body = await getObject(cover.key);
  if (!body) return new Response("File unavailable", { status: 404 });
  const large = largeAddress(url, `/api/journal/issues/${encodeURIComponent(params.id ?? "")}/cover`, body.byteLength, PICTURE_MAX_BYTES);
  if (large) return redirect(large, 302);
  const ext = (cover.key.split(".").pop() ?? "jpg").toLowerCase();
  // Cast: TS 5.7's Uint8Array<ArrayBufferLike> isn't structurally BodyInit, but it is at runtime.
  return new Response(body as unknown as BodyInit, {
    headers: {
      "content-type": MIME[ext] ?? "image/jpeg",
      // Covers change ~never; let browsers and the proxy cache for a day.
      "cache-control": cover.published ? "public, max-age=86400" : UNPUBLISHED_CACHE_CONTROL,
    },
  });
};
