import type { APIRoute } from "astro";

import { UNPUBLISHED_CACHE_CONTROL } from "../../../../../lib/unpublished-cache.js";
import { getIssueCover } from "../../../../../services/journal.js";
import { streamObject } from "../../../../../services/storage.js";

// Issue cover image (public — covers aren't gated; the archive page shows them
// to everyone). Bytes come from object storage via the issue's coverImageKey.
export const prerender = false;

const MIME: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };

export const GET: APIRoute = async ({ params, locals }) => {
  const cover = await getIssueCover(params.id ?? "", locals.actor);
  if (!cover) return new Response("Not found", { status: 404 });
  const stored = await streamObject(cover.key);
  if (!stored) return new Response("File unavailable", { status: 404 });
  const ext = (cover.key.split(".").pop() ?? "jpg").toLowerCase();
  return new Response(stored.body, {
    headers: {
      "content-length": String(stored.size),
      "content-type": MIME[ext] ?? "image/jpeg",
      // Covers change ~never; let browsers and the proxy cache for a day.
      "cache-control": cover.published ? "public, max-age=86400" : UNPUBLISHED_CACHE_CONTROL,
    },
  });
};
