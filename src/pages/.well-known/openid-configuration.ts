import type { APIRoute } from "astro";

import { discoveryDocument } from "../../services/oidc.js";

// OIDC discovery — lets clients (Outline) configure themselves from one URL.
export const prerender = false;

export const GET: APIRoute = async () => {
  const doc = discoveryDocument();
  if (!doc) return new Response("Not found", { status: 404 });
  return new Response(JSON.stringify(doc), {
    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" },
  });
};
