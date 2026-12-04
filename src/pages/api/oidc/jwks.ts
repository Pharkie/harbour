import type { APIRoute } from "astro";

import { jwksDocument } from "../../../services/oidc.js";

// Public signing keys for id_token verification (RS256; kid tracks the key).
export const prerender = false;

export const GET: APIRoute = async () => {
  const doc = jwksDocument();
  if (!doc) return new Response("Not found", { status: 404 });
  return new Response(JSON.stringify(doc), {
    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" },
  });
};
