import type { APIRoute } from "astro";


import { getAdminItemFile } from "../../../../../services/accreditation.js";
import { streamObject } from "../../../../../services/storage.js";
import { contentDisposition } from "../../../../../lib/content-disposition.js";

// Serve an officer-attached file. Gated in the service: staff (people:write)
// always; the owning member only if the item is shared with them. Inline so
// PDFs/images preview; the original filename rides along.
export const prerender = false;

export const GET: APIRoute = async ({ params, locals }) => {
  const file = await getAdminItemFile(locals.actor, params.itemId ?? "");
  if (!file) return new Response("Not found", { status: 404 });
  const stored = await streamObject(file.key);
  if (!stored) return new Response("File unavailable", { status: 404 });
  return new Response(stored.body, {
    headers: {
      "content-length": String(stored.size),
      "content-type": file.mime,
      "content-disposition": contentDisposition("inline", file.name, "attachment"),
      "cache-control": "private, max-age=300",
    },
  });
};
