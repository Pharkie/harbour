import { MARK_EMAIL_PATH } from "./org.js";
import { BRAND } from "./brand.js";

/**
 * THE KILL SWITCH — is the whole public site serving, or a holding page?
 *
 * Taking a SECTION offline (see `site-sections.ts`) covers "Find a therapist is
 * showing the wrong information". This covers the other case: something
 * horrible is happening, nobody can work out which part of the site is doing
 * it, and the developer is not answering. That is a worse moment, and the
 * control has to be usable in it.
 *
 * 🛑 THE ONE RULE THAT MATTERS: IT MUST NOT LOCK OUT THE CONTROL THAT UNDOES IT.
 *
 * Whoever throws this is, by definition, already having a bad day. If the
 * holding page also covered /sign-in and /admin, a signed-out administrator
 * would have taken the site down and locked themselves out of the only screen
 * that puts it back, with no way in short of a developer and an SSH key — which
 * is the person they could not reach in the first place. So the admin, the API
 * and the whole sign-in flow are never covered, whatever the setting says.
 *
 * That is not a hole in it. The public site is what goes dark; Harbour is the
 * lever, and a lever you cannot reach is not a safety feature.
 */

/**
 * Paths the kill switch never covers.
 *
 * 🛑 NOT all of `/api`: a blanket exemption would let anonymous callers book
 * events, donate and send enquiries THROUGH a hidden site, making the confirm
 * dialog's "Nobody can book, donate or contact" a lie for scripted callers.
 * What stays exempt unconditionally: the auth routes (a signed-out
 * administrator has to get in to turn it off), the health endpoint (monitoring
 * must see the truth), and the inbound webhooks and provider callbacks (SES
 * delivery events, Mailchimp, Stripe, Zoom, the OIDC token endpoint), which are
 * other MACHINES reporting or settling things that already happened — money
 * must land even while dark. Every other /api path serves staff only while the
 * site is hidden — the middleware's viewer check handles that, so the admin SPA
 * keeps working. `/_astro` and the icons are here so the admin renders as
 * itself at the moment somebody is trying to fix something.
 */
const EXEMPT = ["/admin", "/api/auth", "/api/health", "/api/email/events", "/api/ext", "/api/stripe", "/api/zoom", "/api/oidc", "/sign-in", "/sign-out", "/forgot-password", "/reset-password", "/two-factor", "/_astro", "/favicon", "/brand", "/robots.txt"] as const;

/** Whether the kill switch leaves this path alone. Prefix match, but only on a
 *  SEGMENT boundary — "/signup" must not be exempted by "/sign-in"'s prefix and
 *  "/administrators" must not be exempted by "/admin". */
export function siteOfflineExempt(pathname: string): boolean {
  return EXEMPT.some((p) => pathname === p || pathname.startsWith(`${p}/`) || (p === "/favicon" && pathname.startsWith("/favicon")));
}

/** What the Society is told it is about to do. One factual line each, no
 *  reassurance — the reader is deciding, not being sold to. */
export const SITE_OFFLINE_CONSEQUENCE: readonly string[] = [
  "Every public page shows a holding message instead: the homepage, Find a therapist, Events, the Journal, and every page you can edit here.",
  "Nobody can join, book an event, donate or contact the Society.",
  // Kept, though it reads like reassurance, because it is the objection that
  // would otherwise stop somebody using this at all — "will we lose our place
  // on Google if we go dark for an afternoon". The section dialog carries no
  // such line: there it would answer a question nobody asked.
  "Search results aren't affected: search engines are told the site is temporarily down, not gone.",
];

/**
 * WHO THE WHOLE SITE SERVES: everyone, only people signed in, or nobody (the
 * kill switch above). One setting with three states on the Pages screen; two
 * columns underneath (`site_offline`, `site_signed_in_only`), and offline wins.
 */
export const SITE_MODES = ["public", "signed_in_only", "offline"] as const;
export type SiteMode = (typeof SITE_MODES)[number];

export const SITE_MODE_LABEL: Record<SiteMode, string> = {
  public: "Public",
  signed_in_only: "Signed-in only",
  // The Pages screen's word for a site that is off ("Unpublish the whole site").
  offline: "Unpublished",
};

export const isSiteMode = (v: unknown): v is SiteMode => typeof v === "string" && (SITE_MODES as readonly string[]).includes(v);

/** The mode the two columns spell. */
export const siteModeOf = (row: { siteOffline: boolean; siteSignedInOnly: boolean }): SiteMode =>
  row.siteOffline ? "offline" : row.siteSignedInOnly ? "signed_in_only" : "public";

/** The confirm's title (with a "?") and its button. */
export const SITE_SIGNED_IN_ONLY_LABEL = "Make the site signed-in only";

/** What the Society is told before it turns signed-in only on. */
export const SITE_SIGNED_IN_ONLY_CONSEQUENCE: readonly string[] = [
  "Anyone not signed in sees the sign-in page instead of the site.",
  "Nobody can join, book an event, donate or contact the Society without signing in.",
  "Links in emails still work: welcome, password reset, unsubscribe and email preferences.",
  "Search engines are told not to list the site.",
];

/**
 * 🛑 SIGNED-IN ONLY: what a signed-out visitor may still reach.
 *
 * Everything the kill switch leaves alone (the sign-in flow, the admin, the
 * webhooks and provider callbacks), plus the doors a person with no session
 * has to come through: the personal welcome link and its set-password step,
 * and every link Harbour emails that carries its own token (the token is the
 * key, as it is for the funnel's exemptions in lib/required-actions.ts). The
 * privacy notice and terms stay readable: the welcome page links them.
 */
const SIGNED_IN_ONLY_PAGES = [
  "/welcome",
  "/unsubscribe",
  "/email-preferences",
  "/verify-email",
  "/confirm-supervision",
  "/subscribe",
  "/confirm-email",
  "/proposals/claim",
  "/emails/view",
  "/campaign-images",
  MARK_EMAIL_PATH,
  "/fonts",
  "/brand",
  "/privacy",
  "/terms",
] as const;

/** The /api routes those pages post to, signed out. Everything else under /api
 *  is refused to a signed-out caller: a site hidden from the public must not
 *  answer its forms, bookings, enquiries or directory to a script either. */
const SIGNED_IN_ONLY_API: readonly RegExp[] = [
  /^\/api\/welcome\/(request|resend)$/,
  /^\/api\/account\/verify-email(\/resend)?$/,
  /^\/api\/confirm-supervision$/,
  /^\/api\/subscribe\/confirm$/,
  /^\/api\/email-preferences$/,
  /^\/api\/events\/[^/]+\/(dietary|feedback\/answer)$/,
  // An API key's upload link, its token its authority (services/agent-links.ts).
  /^\/api\/agent-upload\/[^/]+$/,
  // Its download link, the same way.
  /^\/api\/agent-download\/[^/]+$/,
];

/** An event's own emailed links: the feedback form and the speaker's dietary
 *  form, each carrying its token in the query. */
const EVENT_TOKEN_PAGE = /^\/events\/[^/]+\/(feedback|dietary)$/;

/** An API key's preview link to a page, its token its authority
 *  (services/agent-links.ts `page_preview`). */
const AGENT_PREVIEW_PAGE = /^\/agent-preview\/[^/]+(\/image\/[^/]+)?$/;

/**
 * 🛑 THE GATED BRAND FILES (not shown signed out before launch).
 * They are left out of the static files the build serves ahead of the
 * middleware (src/integrations/site-public.mjs keeps the same list, pinned
 * equal by tests/unit/site-offline.test.ts) and answered by routes instead
 * (src/pages/brand/[file].ts and its siblings, services/site-files.ts
 * `siteFileResponse`), so the gate below covers them: while the site is
 * Signed-in only, a signed-out request for one is refused like any page.
 * `/email-mark.png` is not among them: emails go to the committee only.
 */
export const GATED_BRAND_FILES: readonly string[] = BRAND.gatedFiles;

/** Whether a signed-out request passes while the site is signed-in only.
 *  Matched on the DECODED path, as Astro routes on it. */
export function signedInOnlyExempt(pathname: string): boolean {
  let path = pathname;
  try {
    path = decodeURI(pathname);
  } catch {
    /* malformed escapes match as-is, and earn nothing */
  }
  if (GATED_BRAND_FILES.includes(path.replace(/\/+$/, ""))) return false;
  if (siteOfflineExempt(path)) return true;
  if (path === "/api" || path.startsWith("/api/")) return SIGNED_IN_ONLY_API.some((re) => re.test(path));
  return EVENT_TOKEN_PAGE.test(path) || AGENT_PREVIEW_PAGE.test(path) || SIGNED_IN_ONLY_PAGES.some((p) => path === p || path.startsWith(`${p}/`));
}
