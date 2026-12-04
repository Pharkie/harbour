import type { APIRoute } from "astro";

import { getObject } from "../../services/storage.js";

// Public serving for newsletter block images (referenced by absolute URL in sent
// emails, so they must be reachable without auth). Keys are server-generated
// UUID filenames; validate the shape before touching storage.
export const prerender = false;

const FILE_RE = /^[0-9a-f-]{36}\.(jpg|png|webp|gif)$/i;
const TYPE: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" };

export const GET: APIRoute = async ({ params }) => {
  const file = params.file ?? "";
  if (!FILE_RE.test(file)) return new Response("Not found", { status: 404 });
  const bytes = await getObject(`campaign-images/${file}`);
  if (!bytes) return new Response("Not found", { status: 404 });
  const ext = (file.split(".").pop() ?? "").toLowerCase();
  // Cast: TS 5.7's Uint8Array<ArrayBufferLike> isn't structurally BodyInit, but it is at runtime.
  return new Response(bytes as unknown as BodyInit, {
    headers: { "content-type": TYPE[ext] ?? "application/octet-stream", "cache-control": "public, max-age=31536000, immutable" },
  });
};
