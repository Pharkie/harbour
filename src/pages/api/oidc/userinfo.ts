import type { APIRoute } from "astro";

import { isOidcConfigured, userinfoFor } from "../../../services/oidc.js";

// OIDC userinfo: Bearer access token → the member's identity claims.
export const prerender = false;

export const GET: APIRoute = async ({ request }) => {
  if (!isOidcConfigured()) return new Response("Not found", { status: 404 });
  const header = request.headers.get("authorization");
  const token = header?.startsWith("Bearer ") ? header.slice(7) : null;
  const claims = token ? await userinfoFor(token) : null;
  if (!claims) {
    return new Response(JSON.stringify({ error: "invalid_token" }), {
      status: 401,
      headers: { "Content-Type": "application/json", "WWW-Authenticate": 'Bearer error="invalid_token"' },
    });
  }
  return new Response(JSON.stringify(claims), { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
};
