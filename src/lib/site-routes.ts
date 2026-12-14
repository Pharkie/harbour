import { isFieldPage } from "./site-fields.js";
import { APP_SECTIONS_INFO } from "./site-sections.js";
import { MOVES, REDIRECTS as LEGACY_REDIRECTS, resolveMove, resolveRedirect } from "./redirects.js";
import { isSameSitePath } from "./safe-redirect.js";

// Which public paths belong to CODE, and so cannot be used by an editable page.
//
// Astro gives a real .astro route priority over the `[...slug]` catch-all, so a
// page saved at one of these addresses would save cleanly and never appear.
// Refusing the address up front is the difference between "you can't use that"
// and an editor losing an afternoon to a page that exists and cannot be seen.
//
// 🛑 THIS LIST IS HAND-KEPT, AND SAYS SO. It is not filesystem discovery — the
// public site is server-rendered and has no route manifest to read at runtime.
// What keeps it honest is `tests/unit/site-routes.test.ts`, which walks
// `src/pages` on disk and fails when the two disagree, in either direction. So
// deleting a page's .astro file FAILS the build until the entry here goes too,
// which is exactly the moment that address should become available to the
// editor.

/** Whole namespaces no page may enter, matched as a path prefix. */
export const RESERVED_NAMESPACES = ["api", "admin"] as const;

/** Exact code routes. Derived from src/pages and pinned by the test above. */
export const RESERVED_PATHS: readonly string[] = [
  "404",
  "account",
  "account/accreditation",
  "account/agents",
  "account/details",
  "account/password",
  "account/profile",
  "account/student-status",
  "committee",
  "contact",
  "email-preferences",
  "events/past",
  "events/recordings",
  "find-a-therapist/online",
  "forgot-password",
  "join",
  // The journal's front page. Everything one part below it is SHARED with the
  // editable pages (`SHARED_PREFIXES`), so this is exact rather than a prefix.
  "journal",
  "join/check-your-email",
  "journal/archive-checker",
  "membership",
  "oai",
  "renew",
  "search",
  "sign-in",
  "sign-in/verify",
  "unsubscribe",
  "welcome/sent",
  "welcome/two-factor",
];

/** Code routes with a dynamic segment below them (`/events/[slug]`), so the
 *  whole subtree belongs to code, prefix included. */
export const RESERVED_PREFIXES: readonly string[] = [
  // An agent's preview of a page (services/agent-links.ts).
  "agent-preview",
  // The brand files, answered by a route (lib/site-offline.ts GATED_BRAND_FILES).
  "brand",
  "campaign-images",
  // The link that confirms a member's new sign-in email (services/email-change.ts).
  "confirm-email",
  "confirm-supervision",
  "emails/view",
  "events",
  "find-a-therapist",
  "find-a-therapist/in",
  "journal/issues",
  // The member film and its poster (services/member-film.ts).
  "media",
  // A proposal receipt's "add it to my membership" link (docs/conference-proposals.md).
  "proposals/claim",
  "renew/step",
  "reset-password",
  "subscribe",
  "verify-email",
  "welcome",
  "welcome/step",
];

/**
 * Code routes with a dynamic segment below them that YIELD to an editable page.
 *
 * 🛑 `/journal/<one part>` IS AN ARTICLE'S ADDRESS OR A PAGE'S: a page's
 * address follows the menu, so the Journal's own pages live at `/journal/…`.
 * `pages/journal/[slug].astro` looks for an article first and serves the page
 * at that address when there is none. Which of the two may hold an address is
 * decided by whoever took it first, and the other is refused:
 * `assertAddressFree` in `services/site-addresses.ts` for a page,
 * `journalSlugTaken` in `services/journal.ts` for an article, and a trigger on
 * each table under both (`_journal_pages_and_articles_share_addresses.sql`).
 *
 * Only ONE part below: `/journal/issues/…` is still the code's alone, and so is
 * `/journal/archive-checker`. Two parts below (`/journal/a/b`) is no route at
 * all, so the catch-all serves it like any page.
 */
export const SHARED_PREFIXES: readonly string[] = ["journal"];

/** The article slug an address would be, where an article could hold it:
 *  `journal/for-contributors` → `for-contributors`. Null anywhere else. */
export function sharedSlugOf(slug: string): string | null {
  const clean = slug.replace(/^\/+|\/+$/g, "").toLowerCase();
  for (const prefix of SHARED_PREFIXES) {
    if (!clean.startsWith(`${prefix}/`)) continue;
    const rest = clean.slice(prefix.length + 1);
    if (rest && !rest.includes("/")) return rest;
  }
  return null;
}

/**
 * Reserved routes that are MACHINERY rather than pages of the website: the
 * member's own account area, the sign-in flow, the unsubscribe and preference
 * links an email carries, a staff tool, a protocol endpoint. They are still
 * reserved — nothing may claim their address — but listing them under
 * "Developer pages" in the admin pads that list with things nobody would think
 * to edit, and a list you have to skim past teaches people to skim past it.
 */
const NON_PAGE_PREFIXES = ["account", "sign-in"] as const;
const NON_PAGE_EXACT = [
  "404",
  "forgot-password",
  "unsubscribe",
  "email-preferences",
  "oai",
  "journal/archive-checker",
  // Dynamic prefixes that are machinery rather than pages: an email's
  // view-in-browser link, a supervision confirmation link, a password reset,
  // an agent's page preview.
  "agent-preview",
  "campaign-images",
  "confirm-email",
  "confirm-supervision",
  "emails/view",
  "media",
  "reset-password",
  // The free-first-year application's two steps: the page the join lands on and
  // the link that confirms the address. Machinery, not pages of the website —
  // nobody would think to edit "Check your email", and listing it teaches people
  // to skim the Developer pages list.
  "join/check-your-email",
  "verify-email",
  // A mailing-list sign-up's confirmation link.
  "subscribe",
] as const;

/** Code routes that draw an editable page's words around a layout of their own. */
export const PAGE_DRAWN_BY_CODE: readonly string[] = ["contact"];

/** The developer pages, for the admin's Website list: reserved routes a reader
 *  would recognise as a page of the Society's website. */
export const DEVELOPER_PAGES: readonly string[] = [...RESERVED_PATHS, ...RESERVED_PREFIXES]
  // A FIELD PAGE is a code route whose words the Society edits, so it already has a
  // row of its own from the database. Listing it here too would show it twice,
  // once as editable and once as "Generated".
  .filter((p) => !isFieldPage(p))
  // /contact is a code route that draws an editable page, so it has a row of its
  // own from the database; a second one here would list it twice.
  .filter((p) => !PAGE_DRAWN_BY_CODE.includes(p))
  // The PREFIXES belong here too. Without them the list would omit
  // /find-a-therapist and /events, two of the site's top-level sections, from a
  // screen whose whole job is showing every public page and who can change it.
  .filter((p) => !NON_PAGE_PREFIXES.some((n) => p === n || p.startsWith(`${n}/`)) && !NON_PAGE_EXACT.includes(p as (typeof NON_PAGE_EXACT)[number]))
  .sort();

/**
 * Code pages that mean something only to the visitor a one-time link or a
 * journey brought there: a token page, a step of a wizard, the page after
 * asking for a new link. They are pages of the site, so Built in code lists
 * them; a link to one from a page leads nowhere, so the Internal link picker
 * leaves them out.
 */
export const ONE_TIME_PAGES: readonly string[] = ["proposals/claim", "renew/step", "welcome/sent", "welcome/step", "welcome/two-factor"];

/**
 * Code pages Website → Pages does not list (ruling of 30 Nov): the steps of a
 * member's own journey, which nobody edits and nobody opens from a staff list.
 * The one-time pages, and the two addresses an email sends a member to that
 * only start a journey: /renew (into the annual round) and /welcome (into
 * setting up an account). And /join and /brand, below. Still reserved, still
 * served.
 */
export const PAGES_LIST_HIDDEN: readonly string[] = [
  ...ONE_TIME_PAGES,
  "renew",
  "welcome",
  // The form for ONE chosen membership option, reached only from /membership
  // (without a tier it redirects there): a step of joining, not a page.
  "join",
  // The logo files' folder (pages/brand/[file].ts serves /brand/<file>); /brand
  // alone is a 404, so there is no page to list.
  "brand",
];

/** The code pages a page may link to: every developer page but the one-time
 *  ones. */
/**
 * Where a staff screen's "Open ↗" for a page goes, or null where there is
 * nothing to open. A one-time page needs the token or the journey that brings a
 * visitor there, so it has no link; a page that is not on the site opens as
 * its preview, which only staff can see.
 */
export function siteOpenHref(slug: string, onSite = true): string | null {
  if (ONE_TIME_PAGES.includes(slug)) return null;
  return onSite ? `/${slug}` : `/${slug}?preview=1`;
}

export const LINKABLE_CODE_PAGES: readonly string[] = DEVELOPER_PAGES.filter((p) => !ONE_TIME_PAGES.includes(p));

/**
 * Addresses the legacy WordPress redirect map already claims. `lib/redirects.ts`
 * 301s each of these to a Harbour page at cut-over; a new editable page sitting
 * on one would be shadowed by the redirect and never seen, which is the same
 * failure `isReservedPath` exists to prevent and the same invisibility.
 */
export const LEGACY_REDIRECT_SOURCES: readonly string[] = Object.keys(LEGACY_REDIRECTS).map((p) => p.replace(/^\//, ""));

/** Addresses Harbour's own MOVES map 302s away from (`/directory` →
 *  `/find-a-therapist`) — shadowed the same way, prefix included. */
const MOVED_SOURCES: readonly string[] = Object.keys(MOVES).map((p) => p.replace(/^\//, ""));

/**
 * True when a .astro route SERVES this address — the code owns it, and no page
 * record is involved in whether a visitor gets something.
 *
 * Narrower than `isReservedPath`, deliberately: a redirect source is reserved
 * (nothing may claim it) but is not served by anything, so the two questions
 * have different answers and `chromeLinkIsLive` needs this one.
 */
export function isCodeRoute(slug: string): boolean {
  const clean = slug.replace(/^\/+|\/+$/g, "").toLowerCase();
  if (!clean) return true; // the homepage
  if (RESERVED_NAMESPACES.some((ns) => clean === ns || clean.startsWith(`${ns}/`))) return true;
  if (RESERVED_PATHS.includes(clean)) return true;
  return RESERVED_PREFIXES.some((p) => clean === p || clean.startsWith(`${p}/`));
}

/** True when `slug` collides with a route the code owns. */
export function isReservedPath(slug: string): boolean {
  const clean = slug.replace(/^\/+|\/+$/g, "").toLowerCase();
  if (isCodeRoute(clean)) return true;
  if (LEGACY_REDIRECT_SOURCES.includes(clean)) return true;
  return MOVED_SOURCES.some((p) => clean === p || clean.startsWith(`${p}/`));
}

/**
 * True when the code owns EVERY address below this one, so no page can live
 * anywhere under it: `/events/<anything>` is an event, `/find-a-therapist/<anything>`
 * a therapist, and `/directory/<anything>` forwards to the directory.
 *
 * 🛑 A QUESTION ABOUT A PLACE, NOT ABOUT ONE ADDRESS (#763). One address the
 * code forwards on its own (`/about/news/bulletin-content`, in MOVES) must not
 * send a page moved into News to the top level while the page beside it stays
 * under `/about/news/`. One taken address is refused, the way an address
 * another page holds is; only a place the code owns outright sends a page up to
 * the top level (`joinAddress` in page-address.ts).
 */
export function codeOwnsBelow(slug: string): boolean {
  const clean = slug.replace(/^\/+|\/+$/g, "").toLowerCase();
  if (!clean) return false;
  const within = (p: string) => clean === p || clean.startsWith(`${p}/`);
  return RESERVED_NAMESPACES.some(within) || RESERVED_PREFIXES.some(within) || MOVED_SOURCES.some(within);
}

/**
 * Why a page can't have this address, as the sentence the editor shows, or null
 * when the code leaves it free. One wording for the service and the New page
 * dialog.
 *
 * An address the code FORWARDS is not a developer page, and saying so sent the
 * office looking for a page that does not exist; it names where it forwards.
 */
export function reservedAddressRefusal(slug: string): string | null {
  const clean = slug.replace(/^\/+|\/+$/g, "").toLowerCase();
  if (!isReservedPath(clean)) return null;
  const to = isCodeRoute(clean) ? null : (resolveRedirect(`/${clean}`) ?? resolveMove(`/${clean}`));
  return to ? `/${clean} forwards to ${to}, so a page can't live there` : `/${clean} is a developer page, so it can't be used for an editable one`;
}

/**
 * A readable name for a page that has no record to carry one.
 *
 * 🛑 WHAT THE PUBLIC CALLS A CODED PAGE, which is not what its slug is called.
 * The internal-link picker searches these names, and somebody typing "find"
 * expects Find a therapist. A picker you have to know the URL to search is a
 * picker for developers.
 *
 * The three application sections take their names from APP_SECTIONS_INFO rather
 * than repeating them, so the nav, the offline control and this cannot drift.
 */
const PUBLIC_PAGE_NAMES: Record<string, string> = {
  ...Object.fromEntries(APP_SECTIONS_INFO.map((s) => [s.path.replace(/^\//, ""), s.label])),
  "events/past": "Past events",
  "events/recordings": "Event recordings",
  "find-a-therapist/online": "Therapists working online",
  "find-a-therapist/in": "Therapists by place",
  "journal/issues": "Journal issues",
  join: "Join the Society",
  membership: "Membership",
  committee: "The Committee",
  contact: "Contact the Society",
  // 🛑 THE LAST SEGMENT OF A PATH IS NOT A NAME. `nameFromSlug` falls back to
  // it, which would file these on the Pages screen as "Sent", "Step" and
  // "Claim", rows an office reader cannot place at all. Each is named for what
  // the visitor is doing there.
  "welcome/sent": "A new link is on its way",
  "welcome/step": "Setting up your account",
  "welcome/two-factor": "Setting up two-factor authentication",
  "renew/step": "Renewing your membership",
  "proposals/claim": "Add your proposal to your membership",
};

/** What to call a page the code owns. The public name where there is one, and
 *  otherwise the slug tidied up. */
export function nameFromSlug(slug: string): string {
  const clean = slug.replace(/^\/+|\/+$/g, "");
  const known = PUBLIC_PAGE_NAMES[clean];
  if (known) return known;
  const last = clean.split("/").pop() ?? clean;
  const words = last.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * True when an address points inside this site: a root-relative path. Used by
 * the editor to tell an internal link from an external one when the caret lands
 * in one, because both are <a> and only the href says which.
 *
 * `//evil.example` is protocol-relative and goes OFF this site despite starting
 * with a slash, which is why this is a function and not `href.startsWith("/")`
 * written in three places.
 */
export function isInternalHref(href: string | null | undefined): boolean {
  return isSameSitePath(href);
}

/**
 * The journal's own pages: ordinary editable pages whose words belong to the
 * Journal's editors, so they are edited from Admin > Journal
 * (`/journal/pages`) as well as from Website. A Journal admin holds no Website
 * access, so these three addresses are the whole of what the Journal section
 * lets them change on the public site (services/site-pages.ts `assertPageAccess`).
 */
export const JOURNAL_PAGE_SLUGS: readonly string[] = ["journal/about", "journal/for-contributors", "journal/editorial-board"];
export const isJournalPage = (slug: string): boolean => JOURNAL_PAGE_SLUGS.includes(slug);

/**
 * Pages the Society edits through the RECORD that owns them, not through the page
 * editor: docs/website-editing.md's middle column. Calling these "Developer
 * only" would be the wrong answer to the one question that screen exists to
 * answer: somebody wanting the accounts on the site would email a developer,
 * with the upload screen two clicks away in the same section.
 *
 * `section` is the capability that reaches it, so a role that cannot get there
 * is told the truth for that role rather than sent to a 403.
 */
export const EDITED_ELSEWHERE: Record<string, { label: string; to: string; section: "people" | "journal" | "events" | "emails" | "settings" | "website" }> = {
  committee: { label: "Committee", to: "/committee", section: "people" },
  // A therapist's listing is part of their person record, so Find a therapist
  // is edited from People, whose list is the admin's front door (`/people`
  // redirects to it).
  "find-a-therapist": { label: "People", to: "/", section: "people" },
  events: { label: "Events", to: "/events", section: "events" },
  "events/past": { label: "Events", to: "/events", section: "events" },
  "events/recordings": { label: "Events", to: "/events", section: "events" },
  "find-a-therapist/online": { label: "People", to: "/", section: "people" },
  journal: { label: "Journal", to: "/journal", section: "journal" },
  "journal/issues": { label: "Journal", to: "/journal", section: "journal" },
  membership: { label: "Membership tiers", to: "/membership-tiers", section: "settings" },
  join: { label: "Membership tiers", to: "/membership-tiers", section: "settings" },
  "about/governance/policies": { label: "Website → Files", to: "/website/files", section: "website" },
  "about/governance/accounts": { label: "Website → Files", to: "/website/files", section: "website" },
};

/**
 * Pages the site GENERATES rather than anybody writing: a section's front page,
 * assembled from what is underneath it and from live counts. Saying "generated"
 * is both truer and less discouraging than "developer only".
 */
export const GENERATED_PAGES: Record<string, string> = {
  membership: "Built from the membership tiers and their prices.",
  join: "The signup form, built from the same tiers.",
  "events/past": "The events that have already happened.",
};

/**
 * Can the chrome still link here? Either the code serves the address, or an
 * editable page is live at it.
 *
 * 🛑 THE RAILS AND THE FOOTER FILTER; THEY DO NOT REFUSE. An unpublished page
 * keeps its entries, its link goes quiet, and it comes back when the page
 * does, so taking a page off the site never needs a developer.
 *
 * `live` is null when the read failed, and then everything renders. A database
 * blip must not be able to strip the Society's navigation off its own website —
 * the same fail-open `offlineSections` follows.
 */
export function chromeLinkIsLive(href: string, live: ReadonlySet<string> | null): boolean {
  if (!live) return true;
  const clean = href.replace(/^\/+|\/+$/g, "").toLowerCase();
  return isCodeRoute(clean) || live.has(clean);
}

/**
 * A path a public form may send the reader back to after a POST.
 *
 * 🛑 OUR OWN PAGES ONLY. Every one of these forms carries the return address in
 * a hidden field, so a crafted `next` would otherwise bounce somebody off-site
 * carrying a success message that appears to have come from the Society.
 *
 * Two questions, asked in that order. Does it stay on this site: the one
 * same-origin check, `isSameSitePath`. Is it a page address: segments of
 * letters, digits and hyphens (isValidSlug in site-blocks.ts), so no query
 * string, since the handler appends its own, and no empty segment. A character
 * test alone passed `//134744072`, which a browser reads as https://8.8.8.8/.
 *
 * One rule rather than one per handler: /api/subscribe and /api/contact both
 * ask it.
 */
export const isSafeReturnPath = (path: string): boolean => isSameSitePath(path) && /^\/(?:[a-z0-9-]+\/)*[a-z0-9-]*$/i.test(path);
