import { ORG_CONTACT_EMAIL, ORG_NAME } from "./org.js";
import { sectionForPath, sectionInfo } from "./site-sections.js";

// The responses `src/middleware.ts` builds without touching a request: the
// security headers it merges onto every answer, and the two static pages it
// serves when the site or a section is offline. Pure, so a unit test pins
// them (tests/unit/middleware-responses.test.ts).

// Security response headers, set by the middleware so they're version-controlled and apply
// regardless of which proxy is in front (Caddy already adds HSTS + nosniff;
// these reinforce + extend). The headline is anti-clickjacking: SAMEORIGIN /
// frame-ancestors 'self' — external sites can't frame us, but our OWN pages
// can (the archive-checker embeds our PDF galleys in an iframe).
//
// script-src/style-src come from Astro's CSP (security.csp in astro.config):
// for on-demand pages Astro emits them as a Content-Security-Policy *header*
// with per-build hashes for every script it controls (bundled + island
// hydration) — the strict, XSS-hardening script-src that's the whole point.
// We MERGE the rest onto that header here:
//   - frame-ancestors / base-uri / form-action / object-src — header-only
//     directives (ignored in a <meta> CSP) that Astro doesn't set.
//   - style-src-attr 'unsafe-inline' — Astro's style-src is hashed (no inline),
//     which would block our inline `style=` attributes (progress-bar widths,
//     text-wrap, the Leaflet marker icons). Allowing inline style *attributes*
//     specifically (not <style> blocks, still hashed) keeps those working;
//     style injection is low-risk next to script injection. Astro's own config
//     rejects a `style-src*` directive, so it lives here. Setting the header
//     rather than merging onto it would drop Astro's strict script-src.
/**
 * 🛑 `form-action` MUST NAME STRIPE'S HOSTED PAGES (#588). Chrome applies it to
 * the whole redirect CHAIN, not just the form's `action`, and every paid flow
 * is a form POST to a same-origin endpoint that answers `303` to
 * `checkout.stripe.com` (`billing.stripe.com` for "Visit Stripe for payments and invoices").
 * With `'self'` alone the browser cancels the navigation and the member stays
 * where they were, with nothing reported anywhere but their own console. No
 * test can see it: the e2e Stripe stub never redirects off-site.
 *
 * Both hosts are Stripe's own and TLS-only, and the redirect carries a session
 * id Stripe minted seconds earlier and no form fields at all.
 */
const STRIPE_HOSTED = "https://checkout.stripe.com https://billing.stripe.com";
export const EXTRA_CSP = `style-src-attr 'unsafe-inline'; frame-ancestors 'self'; base-uri 'self'; form-action 'self' ${STRIPE_HOSTED}; object-src 'none'`;
export function withSecurityHeaders(res: Response, referrerPolicy = "strict-origin-when-cross-origin"): Response {
  // Response.redirect()'s headers are immutable, so copy into a fresh Headers
  // and rebuild — works for every response shape (page, JSON, redirect, file).
  const h = new Headers(res.headers);
  h.set("X-Frame-Options", "SAMEORIGIN");
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", referrerPolicy);
  h.set("Permissions-Policy", "geolocation=(self), camera=(), microphone=(), payment=()");
  const astroCsp = h.get("Content-Security-Policy")?.replace(/;\s*$/, ""); // trim trailing ; to avoid ";;"
  h.set("Content-Security-Policy", astroCsp ? `${astroCsp}; ${EXTRA_CSP}` : EXTRA_CSP);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

/**
 * The holding page the kill switch serves: one static message, not editable
 * prose, so throwing the switch asks for no copy and the page works when the
 * Society's own content is the problem. Everything is inline (no stylesheet,
 * font or image): it renders when the site is deliberately not serving.
 */
export function holdingPage(): string {
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Back shortly · ${ORG_NAME}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>body{margin:0;display:grid;place-items:center;min-height:100vh;font:18px/1.6 'Source Sans 3',-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;color:#16120f;background:#f7f6f4;padding:2rem}h1{font-family:Lora,Georgia,'Times New Roman',serif;font-size:2rem;line-height:1.2;font-weight:600;margin:0 0 1rem}a{color:#1c7073}main{max-width:32rem}p{margin:0 0 1rem}</style>
</head><body><main>
<h1>We&rsquo;ll be back shortly</h1>
<p>The ${ORG_NAME} website is temporarily unavailable while we sort something out. Please try again later.</p>
<p>If you need to reach us, email <a href="mailto:${ORG_CONTACT_EMAIL}">${ORG_CONTACT_EMAIL}</a>.</p>
</main></body></html>`;
}

/**
 * What a visitor sees on a section that has been taken offline.
 *
 * Deliberately plain HTML with no layout import: the layout reads settings and
 * counts, and a page explaining that a section is down should not depend on the
 * machinery that might be why it is down. It says what happened and where to
 * go, and nothing else.
 */
export function offlinePage(pathname: string): string {
  // Name the SECTION, not the first path segment: /events.ics and the /api
  // side doors would otherwise render "we have taken eventsics offline".
  // sectionForPath knows every door.
  const key = sectionForPath(pathname);
  const section = key ? sectionInfo(key).label : (pathname.split("/").filter(Boolean)[0] ?? "page");
  const safe = section.replace(/[^a-z0-9 -]/gi, "");
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Temporarily unavailable · ${ORG_NAME}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<style>body{margin:0;display:grid;place-items:center;min-height:100vh;font:18px/1.6 'Source Sans 3',-apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;color:#16120f;background:#f7f6f4;padding:2rem}h1{font-family:Lora,Georgia,'Times New Roman',serif;font-size:2rem;line-height:1.2;font-weight:600;margin:0 0 1rem}a{color:#1c7073}main{max-width:34rem}</style>
</head><body><main>
<h1>This part of the site is temporarily unavailable</h1>
<p>We have taken <strong>${safe}</strong> offline for the moment. Everything else on the site is working normally.</p>
<p><a href="/">Go to the homepage</a> &nbsp;·&nbsp; <a href="/contact">Contact us</a></p>
</main></body></html>`;
}
