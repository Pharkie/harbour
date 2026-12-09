import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";

import { GATED_BRAND_FILES } from "../lib/site-offline.js";

/**
 * Where a file served from the site root lives on disk, for server code that
 * reads it rather than linking it (a certificate's printed mark, a seed's
 * pictures).
 *
 * The same two places, in the same order, as the browser sees them
 * (src/integrations/site-public.mjs): the deployment's own files in
 * `public/site/` first, then the neutral defaults in `public/`. `rel` is the
 * URL path without its leading slash, e.g. `fonts/SourceSerif4-Regular.ttf`.
 *
 * `root` is the app's directory: the working directory for the server, which
 * runs from it in the image and in dev; a seed passes its own.
 */
export function siteFilePath(rel: string, root: string = process.cwd()): string {
  const own = join(root, "public", "site", rel);
  return existsSync(own) ? own : join(root, "public", rel);
}

/**
 * 🛑 `private`, NEVER `public`. These files are behind the Signed-in only gate,
 * and a shared cache keys on the URL, not the session: Cloudflare caches a
 * .svg or .png by its extension, so a signed-in visitor's 200 stored as
 * `public` would be handed to a signed-out one.
 */
export const GATED_CACHE_CONTROL = "private, max-age=3600";

const TYPES: Record<string, string> = { ".svg": "image/svg+xml", ".png": "image/png" };

/**
 * One of the brand's files (lib/site-offline.ts `GATED_BRAND_FILES`), served
 * by a route rather than as a static file, so the middleware's Signed-in only
 * gate stands in front of it. 404 for anything off that list.
 */
export async function siteFileResponse(urlPath: string): Promise<Response> {
  if (!GATED_BRAND_FILES.includes(urlPath)) return new Response("Not found", { status: 404 });
  try {
    const body = await readFile(siteFilePath(urlPath.slice(1)));
    return new Response(body, {
      headers: { "content-type": TYPES[extname(urlPath)] ?? "application/octet-stream", "cache-control": GATED_CACHE_CONTROL },
    });
  } catch {
    return new Response("Not found", { status: 404 });
  }
}
