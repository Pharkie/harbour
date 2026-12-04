import { readdirSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import {
  DEVELOPER_PAGES,
  LEGACY_REDIRECT_SOURCES,
  RESERVED_NAMESPACES,
  RESERVED_PATHS,
  RESERVED_PREFIXES,
  SHARED_PREFIXES,
  chromeLinkIsLive,
  codeOwnsBelow,
  isCodeRoute,
  isInternalHref,
  isReservedPath,
  isSafeReturnPath,
  reservedAddressRefusal,
  sharedSlugOf,
} from "../../src/lib/site-routes.js";

// The pin behind `lib/site-routes.ts`. That module is a hand-kept list and says
// so; this test is what stops it being a hand-kept list that LIES, the failure
// the reality-check rule in docs/conventions.md names (a test whose comment
// claims filesystem discovery while it checks a hand-kept array).
//
// One side of every assertion here comes off the real `src/pages` tree. If a
// developer page is added, or one is deleted during the content import, this
// fails until site-routes.ts is brought back into line.

const PAGES_DIR = new URL("../../src/pages", import.meta.url).pathname;
const SEGMENT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Every route file under src/pages, as a path relative to it. */
function routeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...routeFiles(full));
    else if (entry.name.endsWith(".astro") || entry.name.endsWith(".ts")) out.push(relative(PAGES_DIR, full));
  }
  return out;
}

/** The same derivation the constants were generated from: file path → route. */
function derive(): { exact: Set<string>; prefixes: Set<string> } {
  const exact = new Set<string>();
  const prefixes = new Set<string>();
  for (const file of routeFiles(PAGES_DIR)) {
    let route = file.replace(/\.(astro|ts)$/, "").replace(/\/index$/, "");
    if (route === "index") route = "";
    const parts = route ? route.split("/") : [];
    const dynamic = parts.findIndex((p) => p.startsWith("["));
    if (dynamic >= 0) {
      const prefix = parts.slice(0, dynamic).join("/");
      if (prefix) prefixes.add(prefix);
    } else if (route) {
      exact.add(route);
    }
  }
  // A page slug can only ever be lower-case segments (lib/site-blocks.ts
  // `isValidSlug`), so routes like `sitemap.xml` or `.well-known/…` can never
  // be claimed and are not the list's business. Namespaces are covered by
  // RESERVED_NAMESPACES rather than enumerated file by file.
  const claimable = (p: string): boolean =>
    p.split("/").every((s) => SEGMENT.test(s)) && !RESERVED_NAMESPACES.some((ns) => p === ns || p.startsWith(`${ns}/`));
  return {
    exact: new Set([...exact].filter(claimable)),
    prefixes: new Set([...prefixes].filter(claimable)),
  };
}

describe("reserved public routes", () => {
  it("lists every code route a page slug could otherwise claim — derived from src/pages, not from memory", () => {
    const { exact, prefixes } = derive();
    // A path under a dynamic prefix is already covered by the prefix — except
    // a SHARED one, whose own front page stays the code's while the one part
    // below it is shared with the editable pages.
    const shared = new Set(SHARED_PREFIXES);
    const expectedExact = [...exact].filter((p) => !prefixes.has(p) || shared.has(p)).sort();
    expect([...RESERVED_PATHS].sort()).toEqual(expectedExact);
    expect([...RESERVED_PREFIXES].sort()).toEqual([...prefixes].filter((p) => !shared.has(p)).sort());
  });

  it("every route on disk is refused as a page address", () => {
    const { exact, prefixes } = derive();
    for (const route of [...exact, ...prefixes]) {
      expect(isReservedPath(route), `/${route} is a real page in src/pages but the editor would accept it`).toBe(true);
    }
  });

  it("claims the namespaces and the homepage, whatever the file tree says", () => {
    expect(isReservedPath("api")).toBe(true);
    expect(isReservedPath("api/members")).toBe(true);
    expect(isReservedPath("admin/anything/at/all")).toBe(true);
    expect(isReservedPath("")).toBe(true);
    expect(isReservedPath("/")).toBe(true);
  });

  it("reserves the subtree under a dynamic route, not just its prefix", () => {
    expect(isReservedPath("events")).toBe(true);
    expect(isReservedPath("events/some-event")).toBe(true);
    expect(isReservedPath("journal/issues/37-2")).toBe(true);
  });

  it("🛑 shares /journal/<one part> with the editable pages, and nothing else under it", () => {
    // A page's address follows the menu, so the Journal's
    // own pages live one part below it, where an article's address is.
    // `pages/journal/[slug].astro` serves the article, or the page when no
    // article holds the slug; who may take an address is the services' and the
    // triggers' business (tests/integration/page-addresses.integration.test.ts).
    const { prefixes } = derive();
    for (const p of SHARED_PREFIXES) expect(prefixes.has(p), `${p} is not a dynamic route on disk`).toBe(true);
    expect(isReservedPath("journal")).toBe(true);
    expect(isReservedPath("journal/for-contributors")).toBe(false);
    expect(isReservedPath("journal/for-contributors/style-guide")).toBe(false);
    expect(isReservedPath("journal/issues")).toBe(true);
    expect(isReservedPath("journal/issues/37-2")).toBe(true);
    expect(isReservedPath("journal/archive-checker")).toBe(true);
    expect(sharedSlugOf("journal/for-contributors")).toBe("for-contributors");
    expect(sharedSlugOf("/Journal/Editorial-Board/")).toBe("editorial-board");
    expect(sharedSlugOf("journal/a/b")).toBeNull();
    expect(sharedSlugOf("journal")).toBeNull();
    expect(sharedSlugOf("about/journal")).toBeNull();
  });

  // The organisation's own legacy map is src/site/legacy-redirects.ts; an install with none has no such addresses.
  it.skipIf(LEGACY_REDIRECT_SOURCES.length === 0)("refuses an address the legacy WordPress map already 301s", () => {
    // lib/redirects.ts 301s these to a Harbour page at cut-over. A new editable
    // page on one would be shadowed by the redirect and never seen — the same
    // failure isReservedPath exists to prevent, and just as invisible.
    expect(LEGACY_REDIRECT_SOURCES.length).toBeGreaterThan(10);
    for (const slug of LEGACY_REDIRECT_SOURCES) expect(isReservedPath(slug)).toBe(true);
    expect(isReservedPath("sea-constitution")).toBe(true);
  });

  it("leaves an unused address free", () => {
    expect(isReservedPath("supervision-guidance")).toBe(false);
    expect(isReservedPath("about/what-we-fund")).toBe(false);
  });

  it("🛑 owns everything below a PLACE only where the code owns the whole subtree", () => {
    // Events, the directory and an issue are the code's to the last part.
    expect(codeOwnsBelow("events")).toBe(true);
    expect(codeOwnsBelow("find-a-therapist")).toBe(true);
    expect(codeOwnsBelow("journal/issues")).toBe(true);
    expect(codeOwnsBelow("admin")).toBe(true);
    // A MOVES source forwards its children too (/directory/jane → /find-a-therapist/jane).
    expect(codeOwnsBelow("directory")).toBe(true);
    // One forwarded address is reserved, but it does not make the code own its
    // parent: a page moved into About → News still gets an address there.
    expect(isReservedPath("about/news/bulletin-content")).toBe(true);
    expect(codeOwnsBelow("about/news")).toBe(false);
    expect(codeOwnsBelow("journal")).toBe(false);
    expect(codeOwnsBelow("about")).toBe(false);
    expect(codeOwnsBelow("")).toBe(false);
  });

  it.skipIf(LEGACY_REDIRECT_SOURCES.length === 0)("says why an address is taken: a developer page, or where the code forwards it", () => {
    expect(reservedAddressRefusal("contact")).toBe("/contact is a developer page, so it can't be used for an editable one");
    expect(reservedAddressRefusal("events/anything")).toBe("/events/anything is a developer page, so it can't be used for an editable one");
    expect(reservedAddressRefusal("about/news/bulletin-content")).toBe(
      "/about/news/bulletin-content forwards to /about/publications/bulletin-guidelines, so a page can't live there",
    );
    expect(reservedAddressRefusal("sea-constitution")).toBe("/sea-constitution forwards to /constitution, so a page can't live there");
    expect(reservedAddressRefusal("supervision-guidance")).toBeNull();
  });

  it("lists the developer PAGES without the machinery, and reserves both", () => {
    // The admin shows this list so "can I edit the homepage?" is answered in
    // place rather than by silence. It is a subset of the reserved routes: the
    // account area, the sign-in flow and the unsubscribe links are reserved but
    // are not pages of the website anybody would think to edit.
    // The prose pages are in the editor, so what is left in this list is the
    // app: the directory, events, the journal, contact, join, membership.
    // /contact is an editable page drawn by code, so it is listed as a page, not here.
    expect(DEVELOPER_PAGES).not.toContain("contact");
    expect(DEVELOPER_PAGES).toContain("join");

    // …and NOT /about, which is an ORDINARY EDITABLE PAGE: it renders through
    // [...slug].astro like the other editable pages.
    expect(DEVELOPER_PAGES).not.toContain("about");
    // And not a reserved address: RESERVED_PATHS is derived from src/pages, and
    // a stale entry would put /about in the admin TWICE — once editable and
    // Published, once "Built in code".
    expect(isReservedPath("about")).toBe(false);
    // The homepage is still a field page and still reserved.
    expect(isReservedPath("")).toBe(true);
    // The dynamic-route sections are pages too: a list that omits Find a
    // therapist, Events and the Journal is not a list of the site.
    expect(DEVELOPER_PAGES).toContain("find-a-therapist");
    expect(DEVELOPER_PAGES).toContain("events");
    expect(DEVELOPER_PAGES).toContain("journal");
    expect(DEVELOPER_PAGES).not.toContain("account/password");
    expect(DEVELOPER_PAGES).not.toContain("sign-in");
    expect(DEVELOPER_PAGES).not.toContain("unsubscribe");
    expect(DEVELOPER_PAGES).not.toContain("reset-password");
    expect(DEVELOPER_PAGES).not.toContain("emails/view");
    // Every one of them is still refused as an editable address.
    for (const page of DEVELOPER_PAGES) expect(isReservedPath(page)).toBe(true);
    expect(RESERVED_PATHS).toContain("sign-in");
    expect(isReservedPath("sign-in")).toBe(true);
  });

  it("is case- and slash-insensitive, so a pasted URL can't slip past it", () => {
    expect(isReservedPath("/committee")).toBe(true);
    expect(isReservedPath("Committee")).toBe(true);
    expect(isReservedPath("/committee/")).toBe(true);
  });
});

// 🛑 The Pages screen files a page under the heading the navigation tree gives
// it, not one read off its address (docs/site-navigation.md, decision 8): three
// of the Journal's pages sit at an `/about/…` address and the site draws them
// in the Journal rail. That grouping is `groupPagesByTree`
// (src/lib/site-page-tree.ts), covered by
// tests/integration/pages-follow-tree.integration.test.ts against a real tree.

describe("telling an internal link from an external one", () => {
  it("counts a root-relative path as internal", () => {
    expect(isInternalHref("/membership")).toBe(true);
    expect(isInternalHref("/about/publications/journal")).toBe(true);
  });

  it("does NOT count a protocol-relative address", () => {
    // "//evil.example" starts with a slash and goes off this site entirely,
    // which is why this is a function rather than href.startsWith("/") written
    // in three places.
    expect(isInternalHref("//evil.example/phish")).toBe(false);
  });

  it("counts everything else as external", () => {
    expect(isInternalHref("https://ukcp.org.uk")).toBe(false);
    expect(isInternalHref("mailto:info@example.org")).toBe(false);
    expect(isInternalHref("")).toBe(false);
    expect(isInternalHref(null)).toBe(false);
    expect(isInternalHref(undefined)).toBe(false);
  });
});

// The rails and the footer are rows in `site_nav_entries`, edited from
// Website → Navigation, so no hand-kept list of the links in them can stay
// true. The question the page editor asks — "what does the site's navigation
// lose if this page goes?" — is `pageNavPlacements` in services/site-nav.ts,
// covered against a real tree by
// tests/integration/page-nav-placements.integration.test.ts, which can hide
// an entry and watch the answer change.

describe("whether the chrome may still link somewhere", () => {
  // What the footer and the section rails ask before rendering a link, so that
  // "Hide from the site" on /about/history does not leave "A short history"
  // linked to a bare 404.
  const live = new Set(["about", "about/history", "bursary"]);

  it("drops a page that has been taken off the site", () => {
    expect(chromeLinkIsLive("/about/history", live)).toBe(true);
    expect(chromeLinkIsLive("/sea-dialogues", live)).toBe(false);
    expect(chromeLinkIsLive("/about/publications/advertising", live)).toBe(false);
  });

  it("keeps an address the code serves, which has no page record to hide", () => {
    // /committee is committee.astro and /journal/issues is under a reserved
    // prefix: neither is in the live set, and neither can 404 for this reason.
    expect(chromeLinkIsLive("/committee", live)).toBe(true);
    expect(chromeLinkIsLive("/journal", live)).toBe(true);
    expect(chromeLinkIsLive("/journal/issues", live)).toBe(true);
    expect(chromeLinkIsLive("/", live)).toBe(true);
  });

  it("reads an address the way the arrays write it, with or without slashes", () => {
    expect(chromeLinkIsLive("bursary", live)).toBe(true);
    expect(chromeLinkIsLive("/bursary/", live)).toBe(true);
    expect(chromeLinkIsLive("/BURSARY", live)).toBe(true);
  });

  it("🛑 fails OPEN: an unreadable database leaves the navigation alone", () => {
    // The alternative is a blip stripping the Society's own menus off its
    // website, which is a far larger harm than one stale link. Same rule
    // publicNav and offlineSections follow.
    expect(chromeLinkIsLive("/sea-dialogues", null)).toBe(true);
    expect(chromeLinkIsLive("/anything-at-all", null)).toBe(true);
  });

  it.skipIf(LEGACY_REDIRECT_SOURCES.length === 0)("counts a redirect source as reserved but NOT as a route that serves it", () => {
    // The two questions have different answers, which is why isCodeRoute exists
    // separately: a legacy address is reserved (no page may claim it) and
    // nothing renders there, so it must not be treated as always-live chrome.
    const legacy = "publications"; // the WordPress address, 301'd to /about/publications
    expect(LEGACY_REDIRECT_SOURCES).toContain(legacy);
    expect(isReservedPath(legacy)).toBe(true);
    expect(isCodeRoute(legacy)).toBe(false);
    expect(isCodeRoute("committee")).toBe(true);
  });
});

describe("where a public form may send the reader back to", () => {
  // /api/contact and /api/subscribe redirect to `next` with a status appended.
  // A browser resolves `//134744072` to https://8.8.8.8/, so a check that only
  // looks at the characters waves it through.
  const SITE = "https://harbour.example";

  it.each(["//134744072", "//evil", "//", "/\\evil", "/%5Cevil", "https://evil.example", "/bursary?x=1", "bursary"])("refuses %j", (path) => {
    expect(isSafeReturnPath(path)).toBe(false);
  });

  it("and the protocol-relative ones really do leave, by the URL parser", () => {
    expect(new URL("//134744072", SITE).origin).not.toBe(SITE);
    expect(new URL("//evil", SITE).origin).not.toBe(SITE);
  });

  it.each(["/", "/bursary", "/bursary/", "/about/governance", "/page-3"])("keeps %j", (path) => {
    expect(isSafeReturnPath(path)).toBe(true);
    expect(new URL(path, SITE).origin).toBe(SITE);
  });
});
