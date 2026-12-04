/**
 * THE FUNNEL: what a member has to do before they can do anything else, and
 * where they are allowed to be while they do it. A member who signs in, or
 * opens any page, while they owe the Society the cut-over welcome is sent to
 * it first, then returned to whatever they were trying to do.
 *
 * The annual renewal is not in it: a member whose renewal is due gets a banner
 * on every page instead (lib/renewal-notice.ts), and the renewal journey at
 * `/renew` is theirs to open.
 *
 * One resolver (services/required-actions.ts), one interception point
 * (middleware.ts), one return path (the `next` cookie below). This file is the
 * client-safe half: the routing facts, which the middleware, the pages and the
 * unit tests all read, so the exemption list cannot exist in two versions.
 *
 * 🛑 IT IS A FORCED WALK-THROUGH, NOT A LOCKOUT. Every step of the wizard is
 * skippable, so a member who cannot deal with it this morning clicks through in
 * under a minute and is recorded as having walked it. There is deliberately no
 * "not now" that passes the whole thing by: "before they can do anything else"
 * is the requirement, and a dismiss button is the thing that makes it optional.
 */

/** Every interrupt this funnel knows about, in the order they are asked. */
export type RequiredActionKind = "welcome";

export type RequiredAction = {
  kind: RequiredActionKind;
  /** Where to send the member. Always inside that kind's own `owns` paths. */
  url: string;
};

/**
 * THE ORDERED LIST, as routing.
 *
 * 🛑 ADDING AN INTERRUPT IS ONE ENTRY HERE AND ONE IN
 * `services/required-actions.ts`, AND NOTHING ELSE. An interrupt such as
 * "accept the updated terms" or "read this notice" needs no new mechanism.
 * What an entry owes: a `kind`, the paths its own screens live under, and a
 * predicate saying whether it is unmet.
 *
 * 🛑 `owns` IS WHAT MAKES A REDIRECT LOOP IMPOSSIBLE, so it is not decoration.
 * The interception fires only on a path that is NOT owned by ANY interrupt, and
 * every interrupt's URL is inside its own `owns`, so the page a member is sent
 * to can never itself be a page that sends them somewhere. That invariant is
 * asserted structurally in tests/unit/required-actions.test.ts, against the real
 * resolver, so an entry added later cannot quietly break it.
 *
 * Order matters and is the array's, once there is more than one.
 */
export const REQUIRED_ACTION_ROUTES: Record<RequiredActionKind, readonly string[]> = {
  welcome: ["/welcome"],
};

/** Every path any interrupt owns — the set the interception never fires on. */
export const REQUIRED_ACTION_OWNED: readonly string[] = Object.values(REQUIRED_ACTION_ROUTES).flat();

/**
 * The wizard's trees, both modes: the cut-over welcome and the annual round.
 * Neither is ever intercepted, a `?next=` on either is remembered for the end of
 * the walk, and a `next` may never point into either. The renewal banner is not
 * drawn on them either: the member is already doing what it asks.
 */
export const WIZARD_ROUTES: readonly string[] = [...REQUIRED_ACTION_OWNED, "/renew"];

/**
 * Paths the funnel leaves alone even though no interrupt owns them.
 *
 * Each line is a reason, not a convenience:
 *
 * - **`/api`** — never intercepted at all (see `funnelCandidate`), but listed so
 *   the union is honest when something else reads it.
 * - **The sign-in and password routes.** A member part-way through
 *   authenticating has no session to resolve an action against, and a member
 *   changing a forgotten password must be able to finish. Redirecting the
 *   sign-in page itself is also how you build a loop with no exit.
 * - **`/unsubscribe` and `/email-preferences`.** A member acting on a consent
 *   link is exercising a choice about what the Society sends them, and putting a
 *   wizard in front of that makes the Society harder to leave than to
 *   join. It is the one door that must never be blocked.
 * - **The token doors** — `/verify-email`, `/confirm-supervision`, `/subscribe`, `/confirm-email`. Somebody
 *   following a one-time link is settling a fact for the Society (often on
 *   another member's behalf), and a token spent on a redirect is a token gone.
 * - **`/admin`.** The admin is Harbour's working tool, not the member's own
 *   errand. A registrar who still owed the welcome would otherwise be
 *   locked out of the screen they fix other people's records on — the same
 *   reasoning that keeps the kill switch off /admin (lib/site-offline.ts). They
 *   are still funnelled everywhere else on the site, so nobody is exempted as a
 *   PERSON; one tool is exempted as a place.
 * - **`/_astro`, `/favicon`, `/robots.txt`.** Assets, for the case where a
 *   request for one arrives looking like a document.
 */
const FUNNEL_EXEMPT: readonly string[] = [
  "/api",
  "/admin",
  "/sign-in",
  "/sign-out",
  "/forgot-password",
  "/reset-password",
  "/two-factor",
  "/unsubscribe",
  "/email-preferences",
  "/verify-email",
  "/confirm-supervision",
  "/subscribe",
  "/confirm-email",
  "/_astro",
  "/favicon",
  "/robots.txt",
];

/** Prefix match on a SEGMENT boundary — "/renewals" must not be exempted by
 *  "/renew", and "/administrators" must not be exempted by "/admin". The same
 *  rule, and the same trap, as `siteOfflineExempt`. */
function underAny(pathname: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => pathname === p || pathname.startsWith(`${p}/`) || (p === "/favicon" && pathname.startsWith("/favicon")));
}

/** Whether the funnel leaves this path alone: an interrupt owns it, or it is on
 *  the list above. */
export function funnelExempt(pathname: string): boolean {
  return underAny(pathname, WIZARD_ROUTES) || underAny(pathname, FUNNEL_EXEMPT);
}

/** Whether this path belongs to one of the wizards — where a `?next=` is worth
 *  remembering, and where a `next` must never point. */
export function isRequiredActionPath(pathname: string): boolean {
  return underAny(pathname, WIZARD_ROUTES);
}

/**
 * Whether this request is a page a member is looking at, so it is worth asking
 * whether their renewal is due (the banner). Wider than `funnelCandidate`: the
 * admin carries the banner too. Never an API route or an asset.
 */
export function pageRequest(input: { method: string; accept: string | null; pathname: string }): boolean {
  if (input.method !== "GET" && input.method !== "HEAD") return false;
  if (!(input.accept ?? "").includes("text/html")) return false;
  return !underAny(input.pathname, ["/api", "/_astro"]);
}

/** Whether the renewal banner is drawn on this path: everywhere but the wizards. */
export function showsRenewalBanner(pathname: string): boolean {
  return !underAny(pathname, WIZARD_ROUTES);
}

/**
 * Whether this request is the kind the funnel may intercept: a PAGE a person is
 * looking at.
 *
 * 🛑 NEVER AN API ROUTE, NEVER AN ASSET, NEVER A WRITE. A 303 in front of a
 * form POST loses the body; a 303 in front of `/api/**` turns a JSON caller's
 * error handling into a redirect it never expected; and a stylesheet answered
 * with a redirect to the renewal wizard is a broken page rather than a funnelled
 * one.
 *
 * The test for "a person is looking at this" is the `Accept` header, because it
 * is the one signal the browser sends for exactly that: a document navigation
 * asks for `text/html`, and a stylesheet, an image or an `EventSource` does not.
 * A programmatic `fetch` sending `* / *` is not redirected either, which is the
 * right answer — the funnel is a thing you show a reader, not a status code you
 * return to a script.
 */
export function funnelCandidate(input: { method: string; accept: string | null; pathname: string }): boolean {
  if (input.method !== "GET" && input.method !== "HEAD") return false;
  if (!(input.accept ?? "").includes("text/html")) return false;
  return !funnelExempt(input.pathname);
}

/**
 * Where the member was going, kept across the walk.
 *
 * 🛑 A COOKIE RATHER THAN A QUERY PARAMETER THREADED THROUGH THE WIZARD, and
 * the payment step is why. A member who adds a card leaves the site for Stripe
 * and comes back to `…/step/card?cards=saved&session_id=…`, a URL Stripe
 * builds from what we handed it, carrying none of our own query. Threading
 * `next` would also mean a hidden field on every step form and an append in
 * every route that answers them.
 *
 * Short-lived on purpose: it is a fact about the journey somebody started a few
 * minutes ago, not a preference. It is cleared on sign-out, so a shared computer
 * never returns the next person to the last one's page, and it expires two hours
 * after it was written whatever happens.
 *
 * 🛑 THE WIZARD DOES NOT CLEAR IT AT THE END. The completion page draws the way
 * back as a named link and reads this cookie on every render, so deleting it on
 * the way in would make the link vanish on a refresh. Expiry and sign-out are
 * what bound it.
 */
export const REQUIRED_ACTION_NEXT_COOKIE = "harbour_next";

/** Two hours: long enough to add a card, read an email and come back; short
 *  enough that an abandoned walk is not still steering somebody tomorrow. */
export const REQUIRED_ACTION_NEXT_MAX_AGE = 2 * 60 * 60;
