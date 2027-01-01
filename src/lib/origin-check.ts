import { API_KEY_PREFIX } from "./api-key-limits.js";
import { trustedOrigin } from "./allowed-hosts.js";

// CSRF origin check (we run it ourselves so we can exempt the webhooks below;
// astro.config sets security.checkOrigin:false). Mirrors Astro's built-in: a form-like
// (or content-type-less) state-changing request must carry a same-origin Origin.
// JSON POSTs from our SPA aren't form-like, so they pass; cross-site form posts
// also can't carry our SameSite=Lax cookie, so this is defence-in-depth.
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const FORM_CONTENT_TYPES = ["application/x-www-form-urlencoded", "multipart/form-data", "text/plain"];
// Paths that legitimately receive cross-origin, no-Origin POSTs: provider
// webhooks, and the OIDC token endpoint (a server-to-server form POST from the
// OIDC client, authenticated by client secret rather than cookies).
//
// Every entry here authenticates itself (an HMAC signature: SES/SNS, Stripe,
// Zoom; or a secret in the URL: Mailchimp, which doesn't sign), so the origin
// check adds nothing: there is no ambient cookie for a third party to ride.
// A missing entry fails silently, and only for a provider that posts a form:
// it gets a 403 and the integration never fires. So every webhook is listed,
// whatever content-type it sends.
const ORIGIN_EXEMPT = new Set([
  "/api/email/events", // SES → SNS (signature-verified)
  "/api/stripe/webhook", // Stripe (signature-verified)
  "/api/oidc/token", // OIDC client credentials
  "/api/zoom/events", // Zoom (HMAC over the raw body)
]);

/** Extension webhooks follow the framework's `/api/ext/<key>/webhook` convention
 *  (docs/extensions.md) and each authenticates itself, so the convention is
 *  exempt here and a new add-on needs no entry. */
const EXT_WEBHOOK = /^\/api\/ext\/[a-z0-9-]+\/webhook$/;

/**
 * 🛑 THE ONE TEST FOR "THIS REQUEST CARRIES AN API KEY", used by the
 * middleware to take the keyed path and by the origin check below to skip.
 * A key is a bearer on /api that starts with `hbk_` (services/api-keys.ts).
 * Any other bearer (Outline's OIDC access token at /api/oidc/userinfo) is not a
 * key: it takes the ordinary path untouched and never skips the CSRF check.
 */
export const apiKeyBearer = (request: Request, pathname: string): string | null => {
  if (!pathname.startsWith("/api/")) return null;
  const h = request.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(h.trim());
  return m && m[1]!.startsWith(API_KEY_PREFIX) ? m[1]! : null;
};

/**
 * 🛑 A request carrying an API key skips the check, and ONLY such a request:
 * the middleware authenticates it by the key alone and never reads the
 * session cookie for it, so there is no ambient credential for another site
 * to ride. (A browser cannot send a cross-site Authorization header without a
 * CORS preflight, which Harbour never grants.) `apiKeyBearer` decides.
 */
export function blocksOnOrigin(request: Request, originUrl: URL): boolean {
  if (SAFE_METHODS.has(request.method)) return false;
  // The mail app's Unsubscribe button (RFC 8058): a form POST from the mail
  // provider to the footer link's own address, its token its only authority.
  // This path and method alone.
  if (request.method === "POST" && originUrl.pathname === "/unsubscribe") return false;
  if (apiKeyBearer(request, originUrl.pathname)) return false;
  if (ORIGIN_EXEMPT.has(originUrl.pathname) || EXT_WEBHOOK.test(originUrl.pathname)) return false;
  const ct = (request.headers.get("content-type") ?? "").toLowerCase();
  const formLike = ct === "" || FORM_CONTENT_TYPES.some((t) => ct.includes(t));
  if (!formLike) return false;
  // Compared with the configured origin, never the request's own Host.
  return request.headers.get("origin") !== trustedOrigin(originUrl);
}

