import type { APIRoute } from "astro";

import { isOidcConfigured, redeemCode } from "../../../services/oidc.js";
import { clientIp, consume, isLimited } from "../../../services/rate-limit.js";

// OIDC token endpoint: the client's server exchanges an authorization code for
// tokens. Authenticated by client secret (Basic or form fields), NOT cookies —
// hence its /api/oidc/token entry in the middleware's ORIGIN_EXEMPT set (a
// cross-origin form-encoded POST is this endpoint working as designed).
// Failed attempts are IP-rate-limited against code/secret guessing.
export const prerender = false;

const WINDOW = 15 * 60;
const IP_LIMIT = 30;

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", Pragma: "no-cache" },
  });

function basicAuth(request: Request): { id: string; secret: string } | null {
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Basic ")) return null;
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
  const sep = decoded.indexOf(":");
  if (sep < 0) return null;
  // OAuth Basic credentials are URL-encoded (RFC 6749 §2.3.1).
  return { id: decodeURIComponent(decoded.slice(0, sep)), secret: decodeURIComponent(decoded.slice(sep + 1)) };
}

export const POST: APIRoute = async ({ request, clientAddress }) => {
  if (!isOidcConfigured()) return new Response("Not found", { status: 404 });

  const ip = clientIp(request, clientAddress);
  const key = `oidc-token:${ip}`;
  if (await isLimited(key, IP_LIMIT, WINDOW)) return json({ error: "slow_down" }, 429);

  const form = await request.formData().catch(() => null);
  if (!form) return json({ error: "invalid_request" }, 400);
  if (form.get("grant_type") !== "authorization_code") return json({ error: "unsupported_grant_type" }, 400);

  const basic = basicAuth(request);
  const result = await redeemCode({
    code: form.get("code") as string | null,
    clientId: basic?.id ?? (form.get("client_id") as string | null),
    clientSecret: basic?.secret ?? (form.get("client_secret") as string | null),
    redirectUri: form.get("redirect_uri") as string | null,
    codeVerifier: form.get("code_verifier") as string | null,
  });

  if (!result.ok) {
    await consume(key, IP_LIMIT, WINDOW);
    return json({ error: result.error }, result.error === "invalid_client" ? 401 : 400);
  }
  return json({
    access_token: result.accessToken,
    token_type: "Bearer",
    expires_in: result.expiresIn,
    id_token: result.idToken,
  });
};
