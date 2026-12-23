/**
 * The API routes a signed-out request may reach, as `METHOD /api/path` with
 * Astro's `[param]` for a dynamic segment. The middleware refuses a signed-out
 * request to any other address under /api/ before its handler runs.
 *
 * 🛑 A SECOND WALL, NOT THE ONLY ONE. Every route here still makes its own
 * check (a signature, a token, a paywall, a rate limit), and every route not
 * here still asserts its own role or ownership. The staff role checks stay in
 * the services.
 *
 * A route belongs here only when somebody with no Harbour session has to reach
 * it: a provider's webhook, the sign-in doors and the links in emails that
 * carry their own token, the OIDC endpoints Outline calls, and the public
 * site's forms and files. A member's own route does not: the middleware sends
 * a signed-out browser to sign in for it.
 *
 * tests/integration/api-default-deny.integration.test.ts asks every route
 * signed out, and fails on an entry that names no route.
 */
export const PUBLIC_API_ROUTES = [
  // Monitoring and providers. Each webhook authenticates itself.
  "GET /api/health",
  "POST /api/stripe/webhook",
  "POST /api/email/events",
  "POST /api/zoom/events",
  "GET /api/ext/[key]/webhook",
  "POST /api/ext/[key]/webhook",

  // OIDC: Outline's server and its users' browsers, before any session.
  "GET /api/oidc/authorize",
  "POST /api/oidc/token",
  "GET /api/oidc/userinfo",
  "GET /api/oidc/jwks",

  // Signing in, and the links in emails that carry their own token.
  "POST /api/auth/login",
  "POST /api/auth/login-2fa",
  "POST /api/auth/logout",
  "POST /api/auth/forgot-password",
  "POST /api/auth/reset-password",
  "POST /api/welcome/request",
  "POST /api/welcome/resend",
  "POST /api/account/verify-email",
  "POST /api/account/verify-email/resend",
  "POST /api/confirm-supervision",
  "POST /api/subscribe/confirm",
  "POST /api/email-preferences",
  "POST /api/events/[id]/dietary",
  "POST /api/events/[id]/feedback/answer",
  // An API key's upload link: an agent's shell sends a file's bytes with no
  // session, and the token is its authority (services/agent-links.ts).
  "POST /api/agent-upload/[token]",
  // A key's download link (services/agent-links.ts), the same way.
  "GET /api/agent-download/[token]",

  // The public site's forms.
  "POST /api/contact",
  "POST /api/subscribe",
  "POST /api/donate",
  "POST /api/membership/join",
  "POST /api/directory/[slug]/enquire",
  "POST /api/directory/[slug]/click",
  "GET /api/directory/suggest",
  "POST /api/events/[id]/book",
  "GET /api/events/[id]/checkout-return",
  "POST /api/events/[id]/enquire",
  "POST /api/events/[id]/waiting-list",
  "POST /api/events/[id]/proposals",
  "POST /api/journal/[id]/purchase",
  "POST /api/journal/issues/[id]/purchase",
  "GET /api/journal/purchase/claim",
  "POST /api/journal/[id]/usage",
  "POST /api/journal/issues/[id]/usage",

  // The public site's files. Members-only ones refuse in their own route.
  "GET /api/events/[id]/calendar.ics",
  "GET /api/events/[id]/attachment/[file]",
  "GET /api/journal/galley/[id]",
  "GET /api/journal/issues/[id]/cover",
  "GET /api/journal/issues/[id]/pdf",
  "GET /api/members/[id]/photo",
  "GET /api/members/[id]/speaker-photo",
  "GET /api/website/document/[id]",
  "GET /api/website/image/[id]",
] as const;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Each entry as the method and the path pattern it matches. */
export const PUBLIC_API_MATCHERS = PUBLIC_API_ROUTES.map((line) => {
  const [method, path] = line.split(" ") as [string, string];
  const source = path
    .split("/")
    .map((seg) => (/^\[\w+\]$/.test(seg) ? "[^/]+" : escape(seg)))
    .join("/");
  return { line, method, pattern: new RegExp(`^${source}$`) };
});

/**
 * Whether the middleware refuses this request when nobody is signed in: it is
 * under /api/ and not on the list. Matched on the decoded path, because that
 * is what Astro routes on. HEAD is answered as GET.
 */
export function apiRefusesSignedOut(method: string, pathname: string): boolean {
  let path = pathname;
  try {
    path = decodeURI(pathname);
  } catch {
    /* malformed escapes match as-is, so nothing on the list matches them */
  }
  if (path !== "/api" && !path.startsWith("/api/")) return false;
  const m = method === "HEAD" ? "GET" : method;
  return !PUBLIC_API_MATCHERS.some((e) => e.method === m && e.pattern.test(path));
}

/**
 * The most a POST to one of the public routes above may send: the forms and
 * the sign-in doors, whose bodies are a few fields of text.
 *
 * 🛑 REFUSED BEFORE ANYTHING READS THE BODY. Each of these routes buffers the
 * whole body (`request.formData()`) before its rate limit is reached, so
 * without a cap a handful of large anonymous POSTs is memory on the box that
 * also runs Postgres. The middleware checks the declared length, and refuses a
 * body that declares none (`assertPublicUpload`'s rule).
 */
export const PUBLIC_FORM_MAX_BYTES = 1024 * 1024;

/** Public POSTs the cap does not cover: the call for proposals takes files
 *  and sets its own limit (`maxProposalBodyBytes`), and a provider's webhook
 *  or the OIDC token call is not a form, so a large payload is not refused. */
const OWN_BODY_LIMIT = new Set<(typeof PUBLIC_API_ROUTES)[number]>([
  "POST /api/stripe/webhook",
  "POST /api/email/events",
  "POST /api/zoom/events",
  "POST /api/ext/[key]/webhook",
  "POST /api/oidc/token",
  "POST /api/events/[id]/proposals",
  // Caps itself at the library's largest file (agent-links.ts UPLOAD_MAX_BYTES).
  "POST /api/agent-upload/[token]",
]);

/** The body cap for this request, or null when it has none here. */
export function publicFormBodyCap(method: string, pathname: string): number | null {
  if (method !== "POST") return null;
  let path = pathname;
  try {
    path = decodeURI(pathname);
  } catch {
    /* malformed escapes match as-is */
  }
  const hit = PUBLIC_API_MATCHERS.find((e) => e.method === "POST" && e.pattern.test(path));
  if (!hit || OWN_BODY_LIMIT.has(hit.line as (typeof PUBLIC_API_ROUTES)[number])) return null;
  return PUBLIC_FORM_MAX_BYTES;
}

/** Whether a body is over `cap` by what it declares, or declares no length
 *  while sending one (chunked). */
export function bodyOverCap(headers: Headers, cap: number): boolean {
  const declared = headers.get("content-length");
  if (declared === null) return headers.has("transfer-encoding");
  const n = Number(declared);
  return !Number.isFinite(n) || n < 0 || n > cap;
}
