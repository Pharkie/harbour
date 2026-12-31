import { defineMiddleware } from "astro:middleware";

import { resolveMove, resolveRedirect } from "./lib/redirects.js";
import { mayBeCounted } from "./lib/analytics-address.js";
import { parseOjsArticleAddress } from "./lib/ojs-article-urls.js";
import { holdingPage, offlinePage, withSecurityHeaders } from "./lib/middleware-responses.js";
import { apiRefusesSignedOut, bodyOverCap, publicFormBodyCap } from "./lib/public-api.js";
import {
  funnelCandidate,
  isRequiredActionPath,
  pageRequest,
  REQUIRED_ACTION_NEXT_COOKIE,
  REQUIRED_ACTION_NEXT_MAX_AGE,
} from "./lib/required-actions.js";
import { hostAllowed, HOST_EXEMPT_PATHS } from "./lib/allowed-hosts.js";
import { apiKeyBearer, blocksOnOrigin } from "./lib/origin-check.js";
import { safeNextPath } from "./lib/safe-redirect.js";
import { moduleOffPath } from "./lib/modules.js";
import { inItsPlace } from "./lib/request-places.js";
import { signedInOnlyExempt, siteOfflineExempt } from "./lib/site-offline.js";
import { actorFor, SESSION_COOKIE, validateSessionToken } from "./services/auth.js";
import { isStaff } from "./services/authz.js";
import type { KeyFlight } from "./services/api-key-guard.js";

/**
 * The answer to a signed-out request for an API route that needs a session. A
 * browser's form post or link is sent to sign in and back: to the page the form
 * was on, or to the address itself for a link. Anything else gets the 403 the
 * services give a signed-out caller.
 */
function signedOutRefusal(request: Request, url: URL): Response {
  if ((request.headers.get("accept") ?? "").includes("text/html")) {
    let back: string | null = null;
    if (request.method === "GET" || request.method === "HEAD") back = safeNextPath(`${url.pathname}${url.search}`);
    else {
      try {
        const ref = new URL(request.headers.get("referer") ?? "");
        if (ref.origin === url.origin) back = safeNextPath(`${ref.pathname}${ref.search}`);
      } catch {
        /* no referer: sign in, then the default landing */
      }
    }
    return new Response(null, { status: 303, headers: { Location: back ? `/sign-in?next=${encodeURIComponent(back)}` : "/sign-in" } });
  }
  return new Response(JSON.stringify({ error: "Sign in to continue" }), { status: 403, headers: { "content-type": "application/json" } });
}

/** A public form's body over the cap: JSON for the islands that post with
 *  fetch, plain text for a browser's own form post, like the origin refusal. */
function tooLargeRefusal(request: Request): Response {
  const message = "That is more than this form takes.";
  if ((request.headers.get("accept") ?? "").includes("text/html")) return new Response(message, { status: 413, headers: { "content-type": "text/plain; charset=utf-8" } });
  return new Response(JSON.stringify({ error: message }), { status: 413, headers: { "content-type": "application/json" } });
}

/** The largest JSON body a keyed request may send: every one is read for
 *  screening. */
const SCREEN_BODY_MAX = 256 * 1024;

const jsonError = (status: number, body: Record<string, unknown>): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Context = Parameters<Parameters<typeof defineMiddleware>[0]>[0];

/** A keyed request, inside the key's in-flight cap (`claimInFlight`), which is
 *  checked before anything touches the database. */
async function keyedRequest(context: Context, secret: string, next: () => Promise<Response>): Promise<Response> {
  const { claimInFlight } = await import("./services/api-key-guard.js");
  const release = claimInFlight(secret);
  if (!release) {
    return new Response(JSON.stringify({ error: "This key already has requests running. Send one at a time." }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "1" },
    });
  }
  try {
    return await screenedRequest(context, secret, release, next);
  } finally {
    release();
  }
}

async function screenedRequest(context: Context, secret: string, flight: KeyFlight, next: () => Promise<Response>): Promise<Response> {
  const { authenticateKey, requestKey } = await import("./services/api-keys.js");
  const { classifyKeyRequest, normaliseKeyPath } = await import("./lib/api-key-limits.js");
  const { REFUSED, refuseKeyRequest } = await import("./services/api-key-guard.js");
  const auth = await authenticateKey(secret);
  if (!auth.ok) return jsonError(401, { error: auth.error });
  // A held request runs alone across all its owner's keys (`claimAlone`).
  if (!flight.bindOwner(auth.key.memberId)) {
    return new Response(JSON.stringify({ error: "A held request with another of this owner's keys is running. Send this again in a moment." }), {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "1" },
    });
  }
  const viaKey = { id: auth.key.id, name: auth.key.name, grants: auth.key.grants };
  context.locals.member = auth.member;
  context.locals.actor = { ...actorFor(auth.member)!, viaKey };

  const { staffApiNeedsTwoFactor } = await import("./services/two-factor.js");
  if (await staffApiNeedsTwoFactor(auth.member.id, context.locals.actor, context.url.pathname)) {
    return jsonError(403, { error: "Two-factor authentication is required for staff accounts." });
  }

  const path = normaliseKeyPath(context.url.pathname);
  if (!path) return jsonError(400, { error: "Bad path." });
  const req = context.request;
  const route = classifyKeyRequest(req.method, path, {});
  if (route.refused) return jsonError(403, { error: await refuseKeyRequest({ ...auth.key, ownerName: auth.member.name }, context.locals.actor, req.method, path) });

  // 🛑 A keyed message is bounded and JSON before the endpoint reads it.
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
    const media = (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    const length = Number(req.headers.get("content-length") ?? NaN);
    if (length > SCREEN_BODY_MAX) return jsonError(413, { error: "That is more than an API key request takes." });
    const bodyText = await req.clone().text();
    if (bodyText.length > SCREEN_BODY_MAX) return jsonError(413, { error: "That is more than an API key request takes." });
    if (media !== "application/json" && bodyText !== "") return jsonError(415, { error: "Send the body as JSON, with Content-Type: application/json." });
  }
  // The MCP endpoint screens each message itself, a tool call as its tool's
  // route (services/mcp.ts), with this request's in-flight place so a held
  // tool runs alone. 🛑 IT IS THE ONLY ROUTE A KEY REACHES (lib/api-key-routes.ts,
  // "tools only"): anything else that got this far is refused, fail closed.
  const { MCP_PATH } = await import("./lib/mcp-tools.js");
  if (path === MCP_PATH) return requestKey.run({ ...viaKey, flight }, () => next());
  return jsonError(403, { error: REFUSED });
}

/** Resolve a configured old single-event address. The destination still goes
 * through the normal visibility gates; do not reveal publication by changing
 * that destination while a visitor cannot see the event section. */
async function legacyEventRedirect(context: Context, to: string, slug: string): Promise<Response> {
  const temporary = (location: string) => new Response(null, { status: 302, headers: { Location: location + context.url.search, "cache-control": "no-store" } });
  const { offlineSections, siteMode } = await import("./services/settings.js");
  const mode = await siteMode();
  if (mode === "offline" || (await offlineSections()).includes("events")) return temporary(to);
  if (mode === "signed_in_only") {
    const token = context.cookies.get(SESSION_COOKIE)?.value;
    if (!token || !(await validateSessionToken(token))) return temporary(to);
  }
  try {
    const { publishedEventExists } = await import("./services/events-read.js");
    if (!(await publishedEventExists(decodeURIComponent(slug)))) return temporary("/events");
  } catch (err) {
    if (err instanceof URIError) return temporary(to);
    console.error("[event-redirect] could not look up the event", err);
    return new Response("Service unavailable", { status: 503, headers: { "cache-control": "no-store", "retry-after": "300" } });
  }
  if (mode === "signed_in_only") return temporary(to);
  return new Response(null, { status: 301, headers: { Location: to + context.url.search } });
}

// Resolves the session cookie to locals.member / locals.actor on every request,
// so pages and API routes authorise off real identity. Authorisation lives in
// the services and routes; the gates here are the ones every path must pass:
// the offline switches, /api's default-deny for a signed-out request, staff
// 2FA on /api, the UKCP renewals switch and the required-action funnel.
// 🛑 COUNTED FIRST, before anything reads the database (lib/request-places.ts).
export const onRequest = defineMiddleware((context, next) => inItsPlace(context.request, () => respond(context, next)));

async function respond(context: Context, next: Parameters<Parameters<typeof defineMiddleware>[0]>[1]): Promise<Response> {
  // 🛑 A HOST THAT IS NOT ONE OF OURS IS REFUSED FIRST (lib/allowed-hosts.ts).
  // Through the proxy the Host is always ours; a caller that reaches the app
  // directly writes it, and every address built from it would follow. Only
  // the liveness probe is let through, for the deploy's checks by container name.
  // 🛑 THE HEADER, NOT `context.url.host`: for a host it was not told of, Astro
  // puts `localhost` there, which a local installation serves. The URL only
  // answers for a request with no Host at all.
  if (!hostAllowed(context.request.headers.get("host") ?? context.url.host) && !(["GET", "HEAD"].includes(context.request.method) && HOST_EXEMPT_PATHS.has(context.url.pathname))) {
    return withSecurityHeaders(new Response("Unknown host", { status: 421, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } }));
  }
  // Legacy-URL 301s (lib/redirects.ts). Dormant until the old domains point here;
  // safe methods only, before auth — no point resolving a session we'll redirect.
  if (context.request.method === "GET" || context.request.method === "HEAD") {
    // An old OJS article address goes to its own article (lib/ojs-article-urls.ts),
    // before the section-level map below sends the rest of /ea to /journal.
    // Only an id Harbour does not hold reaches that map: a failed lookup is a
    // 503, and an offline site or journal is left to the offline gate, because
    // the map's 301 to /journal would be kept for good.
    const ojs = parseOjsArticleAddress(context.url.pathname);
    const ojsRedirect = ojs ? await (await import("./services/ojs-article-redirect.js")).ojsArticleRedirect(ojs) : null;
    if (ojsRedirect?.kind === "redirect") {
      return withSecurityHeaders(new Response(null, { status: ojsRedirect.status, headers: { Location: ojsRedirect.location + context.url.search } }));
    }
    if (ojsRedirect?.kind === "unavailable") {
      return withSecurityHeaders(new Response("Service unavailable", { status: 503, headers: { "cache-control": "no-store", "retry-after": "300" } }));
    }
    const to = ojsRedirect?.kind === "offline" ? null : resolveRedirect(context.url.pathname);
    const eventAlias = context.url.pathname.match(/^\/event\/([^/]+)\/*$/);
    if (eventAlias && to === `/events/${eventAlias[1]}`) {
      return withSecurityHeaders(await legacyEventRedirect(context, to, eventAlias[1]!));
    }
    // Wrapped like every other response — the security headers apply "regardless",
    // including to redirects.
    if (to) return withSecurityHeaders(new Response(null, { status: 301, headers: { Location: to + context.url.search } }));
    // Harbour's own moved paths (lib/redirects.ts MOVES): 302 while the beta
    // means there is nothing external to teach the new address permanently.
    const moved = resolveMove(context.url.pathname);
    if (moved) return withSecurityHeaders(new Response(null, { status: 302, headers: { Location: moved + context.url.search } }));
  }
  // Start the pg-boss job runner once, in production, so scheduled campaign sends
  // resume after a restart (idempotent; fire-and-forget so it adds no latency).
  // Dev/test/e2e start it on demand instead (scheduleCampaign calls ensureJobs).
  if (import.meta.env.PROD) {
    void import("./services/jobs.js").then((m) => m.ensureJobs()).catch((err) => console.error("[pg-boss] start failed", err));
    void import("./services/directory-place-pages.js").then((m) => m.warmPlaceCounts()).catch(() => undefined);
  }
  if (blocksOnOrigin(context.request, context.url)) {
    return withSecurityHeaders(new Response("Cross-site form submission forbidden", { status: 403 }));
  }
  // 🛑 A PUBLIC FORM'S BODY IS CAPPED HERE, before the session lookup and
  // before any route buffers it (lib/public-api.ts, PUBLIC_FORM_MAX_BYTES).
  const bodyCap = publicFormBodyCap(context.request.method, context.url.pathname);
  if (bodyCap !== null && bodyOverCap(context.request.headers, bodyCap)) {
    return withSecurityHeaders(tooLargeRefusal(context.request));
  }
  // 🛑 A SECTION TAKEN OFFLINE IS REFUSED HERE, not in each route: a section
  // is taken down because it shows something wrong, a route that still answers
  // has not taken it down, and a new page cannot be added without the rule
  // applying to it. Staff pass, to check what they took down.
  //
  // 🛑 THE KILL SWITCH, checked before the per-section one: if the whole site is
  // down, which section a path belongs to stops mattering. 503 with
  // Retry-After, not 410, so search engines keep every URL while the site is
  // dark. `siteOfflineExempt` (lib/site-offline.ts) keeps the screen that
  // undoes it reachable. Every method: a hidden site must refuse WRITES too.
  // 🛑 A REQUEST WITH AN API KEY PASSES, as staff do: only a staff member's
  // key authenticates, and it reaches the MCP endpoint and nothing else
  // (`screenedRequest`), so a key that took the site offline can put it back.
  if (!siteOfflineExempt(context.url.pathname) && !apiKeyBearer(context.request, context.url.pathname)) {
    const { siteIsOffline } = await import("./services/settings.js");
    if (await siteIsOffline()) {
      const staffToken = context.cookies.get(SESSION_COOKIE)?.value ?? null;
      const viewer = staffToken ? await validateSessionToken(staffToken) : null;
      if (!viewer || !isStaff(viewer)) {
        return withSecurityHeaders(
          new Response(holdingPage(), {
            status: 503,
            headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "retry-after": "3600" },
          }),
        );
      }
    }
  }

  // 🛑 A MODULE THAT IS OFF HERE (lib/modules.ts): its addresses answer as
  // absent to everyone, a key included, before anything reads a session, and
  // before the offline sections' 503, which would name a section not run here.
  {
    let path = context.url.pathname;
    try {
      path = decodeURI(path);
    } catch {
      /* malformed escapes match as-is */
    }
    if (moduleOffPath(path)) {
      if (path.startsWith("/api/")) return withSecurityHeaders(jsonError(404, { error: "Not found." }));
      const page = await context.rewrite("/404");
      return withSecurityHeaders(new Response(page.body, { status: 404, headers: page.headers }));
    }
  }

  // Every method, not just GET/HEAD: an offline section must also refuse its
  // WRITES — an enquiry to an offline directory or a booking on an offline
  // event is content moving through the section's other doors. Staff pass, so
  // the admin SPA's own /api calls are unaffected.
  {
    const { offlineSections } = await import("./services/settings.js");
    const { pathIsOffline } = await import("./lib/site-sections.js");
    const off = await offlineSections();
    // 🛑 Match on the DECODED path, because that is what Astro routes on:
    // /%64irectory/jane-smith is /directory/jane-smith. The kill switch above
    // is default-deny, so an encoded path merely fails to earn an exemption
    // there.
    let matchPath = context.url.pathname;
    try {
      matchPath = decodeURI(matchPath);
    } catch {
      /* malformed escapes match as-is */
    }
    if (off.length && pathIsOffline(matchPath, off)) {
      const staffToken = context.cookies.get(SESSION_COOKIE)?.value ?? null;
      const viewer = staffToken ? await validateSessionToken(staffToken) : null;
      if (!viewer || !isStaff(viewer)) {
        // 503 + Retry-After, NOT 410: this state has a "Put back" button, so it
        // is temporary by design, and 410 invites search engines to drop every
        // member profile and article URL over a weekend outage.
        return withSecurityHeaders(
          new Response(offlinePage(matchPath), {
            status: 503,
            headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "retry-after": "3600" },
          }),
        );
      }
    }
  }

  // 🛑 AN API KEY (services/api-keys.ts): `Authorization: Bearer <key>` on
  // /api builds the same actor a session does, plus `viaKey`, and the cookie is
  // never read for it. Every keyed request passes the detection layer
  // (services/api-key-guard.ts) before its handler, and runs inside
  // `requestKey` so the audit trail can name the key.
  // A bearer that is not a key (Outline's OIDC token) goes the ordinary way.
  const bearer = apiKeyBearer(context.request, context.url.pathname);
  if (bearer) return withSecurityHeaders(await keyedRequest(context, bearer, next));

  const token = context.cookies.get(SESSION_COOKIE)?.value ?? null;
  const member = token ? await validateSessionToken(token) : null;
  // A token that no longer validates (expired/revoked) → clear the stale cookie.
  if (token && !member) context.cookies.delete(SESSION_COOKIE, { path: "/" });
  context.locals.member = member;
  context.locals.actor = actorFor(member);

  // 🛑 SIGNED-IN ONLY (lib/site-offline.ts `SiteMode`): a signed-out request
  // for anything but the doors in `signedInOnlyExempt` is sent to sign in and
  // back, the way a signed-out request for a member's own route is. Any
  // session passes, a member with no staff role too; an API key returned
  // above. Search engines are told on the refusal itself, since every address
  // answers with it.
  if (!member && !signedInOnlyExempt(context.url.pathname)) {
    const { siteMode } = await import("./services/settings.js");
    if ((await siteMode()) === "signed_in_only") {
      const refusal = signedOutRefusal(context.request, context.url);
      refusal.headers.set("X-Robots-Tag", "noindex, nofollow");
      refusal.headers.set("cache-control", "no-store");
      return withSecurityHeaders(refusal);
    }
  }

  // 🛑 /api IS DEFAULT-DENY FOR A SIGNED-OUT REQUEST. Only the routes in
  // lib/public-api.ts are reached without a session; every other one is
  // refused here, before its handler reads anything. Each route keeps its own
  // check behind this one.
  if (!member && apiRefusesSignedOut(context.request.method, context.url.pathname)) {
    return withSecurityHeaders(signedOutRefusal(context.request, context.url));
  }

  // Staff 2FA is enforced HERE as well as on the admin page: the admin is a
  // client-side SPA, so the page shell holds no data and every piece of member PII
  // arrives over /api/**. The policy itself lives in services/two-factor.ts —
  // middleware is the chokepoint, not the place the rule is written.
  const { staffApiNeedsTwoFactor } = await import("./services/two-factor.js");
  if (member && (await staffApiNeedsTwoFactor(member.id, context.locals.actor, context.url.pathname))) {
    // A browser form post is a page load, so a JSON body would be the page it
    // shows: send it to the set-up screen. A script's fetch still gets the 403.
    if (context.request.headers.get("sec-fetch-mode") === "navigate") {
      return withSecurityHeaders(new Response(null, { status: 303, headers: { location: "/admin/set-up-two-factor" } }));
    }
    return withSecurityHeaders(
      new Response(JSON.stringify({ error: "Two-factor authentication is required for staff accounts. Set it up at /admin/set-up-two-factor." }), {
        status: 403,
        headers: { "content-type": "application/json" },
      }),
    );
  }

  // 🛑 THE UKCP RENEWALS SWITCH (lib/ukcp-renewals.ts): the renewal feature's
  // addresses answer as absent to anyone the setting does not show it to, here
  // rather than in each route, so a route added tomorrow is covered tomorrow.
  // The registration's own fields are not among them.
  {
    const { ukcpRenewalsPath, ukcpSupervisorPath, ukcpRenewalsVisible } = await import("./lib/ukcp-renewals.js");
    let path = context.url.pathname;
    try {
      path = decodeURI(path);
    } catch {
      /* malformed escapes match as-is */
    }
    const supervisor = ukcpSupervisorPath(path);
    if (supervisor || ukcpRenewalsPath(path)) {
      const { ukcpRenewalsSetting } = await import("./services/settings.js");
      const setting = await ukcpRenewalsSetting();
      if (supervisor ? setting.mode === "off" : !ukcpRenewalsVisible(setting, member?.id)) {
        if (path.startsWith("/api/")) return withSecurityHeaders(jsonError(404, { error: "Not found." }));
        const page = await context.rewrite("/404");
        return withSecurityHeaders(new Response(page.body, { status: 404, headers: page.headers }));
      }
    }
  }

  // 🛑 THE REQUIRED-ACTION FUNNEL, the one interception point. An
  // authenticated PAGE request asks the resolver what this member owes (the
  // cut-over welcome), and a member who owes something is sent there
  // first, carrying where they were going. Middleware, so no new page escapes
  // it. The resolver is only asked about a path no interrupt owns and no
  // exemption covers (`funnelCandidate`), so the admin, the API, the auth
  // routes, the consent doors and the wizards never pay for it, and the page a
  // member is sent to cannot send them anywhere: the loop proof, which
  // tests/unit/required-actions.test.ts asserts against the real list.
  if (member && funnelCandidate({ method: context.request.method, accept: context.request.headers.get("accept"), pathname: context.url.pathname })) {
    const { requiredActionFor } = await import("./services/required-actions.js");
    const action = await requiredActionFor(context.locals.actor);
    if (action) {
      // The whole URL, not just the path: a member sent away from
      // /find-a-therapist?county=Devon wants their search back, not the top of
      // the directory.
      const back = `${context.url.pathname}${context.url.search}`;
      const to = `${action.url}?next=${encodeURIComponent(back)}`;
      return withSecurityHeaders(new Response(null, { status: 303, headers: { Location: to } }));
    }
  }

  // THE RENEWAL NOTICE: asked once here, for every page a signed-in member
  // opens (the admin's included), and handed to the layouts through `locals`,
  // which draw the banner (components/RenewalBanner.astro) and the renewal
  // journey's opening lines. A nudge, never a redirect (lib/renewal-notice.ts).
  context.locals.renewalNotice = null;
  if (member && pageRequest({ method: context.request.method, accept: context.request.headers.get("accept"), pathname: context.url.pathname })) {
    const { renewalNoticeFor } = await import("./services/required-actions.js");
    context.locals.renewalNotice = await renewalNoticeFor(member.id);
  }

  // A wizard page carrying `?next=` records it for the end of the walk. Set
  // here rather than by the redirect above so that ONE mechanism serves both the
  // funnel and a link that wants a return — a reminder email's CTA, say. It is
  // only written when a `next` is actually present, so it survives the walk
  // rather than being cleared by the first step that has no query.
  if (member && isRequiredActionPath(context.url.pathname)) {
    const wanted = safeNextPath(context.url.searchParams.get("next"));
    // 🛑 NEVER BACK INTO A WIZARD. A `next` pointing at a step would end the
    // journey by starting it again — and the only way one gets there is a
    // hand-made link, since the funnel never fires on a path an interrupt owns.
    if (wanted && !isRequiredActionPath(new URL(wanted, context.url.origin).pathname)) {
      context.cookies.set(REQUIRED_ACTION_NEXT_COOKIE, wanted, {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        maxAge: REQUIRED_ACTION_NEXT_MAX_AGE,
        secure: context.url.protocol === "https:",
      });
    }
  }

  // A page whose address holds a secret link sends only the origin onwards
  // (lib/analytics-address.ts).
  return withSecurityHeaders(await next(), mayBeCounted(context.routePattern, context.url) ? undefined : "strict-origin");
}
