import { describe, expect, it } from "vitest";

import { groupPagesByTree, NO_MENU_PLACEMENT, ORPHAN_GROUP, navPlacements, suggestAddress, utilityRuns } from "../../src/lib/site-page-tree.js";
import type { NavTreeEntry } from "../../src/lib/site-nav.js";

/**
 * THE NEW PAGE DIALOG'S TWO ANSWERS: where a page goes, and what it is called.
 *
 * Neither may offer something the server then refuses. A picker that wastes
 * the click is worse than no picker: the office would have to know which
 * addresses the code owns, which is a fact about Astro.
 *
 * `pages-follow-tree.integration.test.ts` runs `navPlacements` over the REAL
 * seed, which is the honest test of "does it agree with the site". This one is
 * for the shapes that seed does not have — an offline entry, a leaf, a footer
 * column — built by hand so each rule is exercised on its own.
 */

let n = 0;
const entry = (e: Partial<NavTreeEntry> & { label: string }): NavTreeEntry => ({
  id: `id-${++n}`,
  root: "menu",
  parentId: null,
  position: n,
  kind: "page",
  pageId: null,
  slug: e.label.toLowerCase().replace(/\s+/g, "-"),
  required: false,
  published: true,
  ...e,
});

describe("where a new page may go", () => {
  it("offers the top menu, every section, and a group that already holds pages", () => {
    const about = entry({ label: "About", slug: "about" });
    const governance = entry({ label: "Governance", slug: "about/governance", parentId: about.id });
    const constitution = entry({ label: "Constitution", slug: "constitution", parentId: governance.id });
    const places = navPlacements([about, governance, constitution]);
    expect(places.map((p) => p.label)).toEqual(["The top menu", "About", "About → Governance", ORPHAN_GROUP]);
    // A group's children are not offered: the rail draws links and one level of
    // groups, so a fourth level is a promise the screen cannot keep.
    expect(places.map((p) => p.label)).not.toContain("About → Governance → Constitution");
  });

  it("🛑 does not offer a LEAF as somewhere to put something under", () => {
    // Offering every level-1 row would let a page be filed beneath a page that
    // has nothing beneath it, turning a rail entry into a group by side effect.
    const about = entry({ label: "About", slug: "about" });
    const approach = entry({ label: "The existential approach", slug: "about/existential-approach", parentId: about.id });
    expect(navPlacements([about, approach]).map((p) => p.label)).toEqual(["The top menu", "About", ORPHAN_GROUP]);
  });

  it("🛑 does not offer an empty entry that is off the site", () => {
    // The list offered "About → A short history" — a page that has been off the
    // site since launch — as somewhere to file a new page, which puts the new
    // page where nobody can reach it and says nothing about that.
    const about = entry({ label: "About", slug: "about" });
    const approach = entry({ label: "The existential approach", slug: "about/existential-approach", parentId: about.id });
    const news = entry({ label: "News", slug: "news", published: false });
    expect(navPlacements([about, approach, news]).map((p) => p.label)).toEqual(["The top menu", "About", ORPHAN_GROUP]);
  });

  it("🛑 offers a place at every level that holds pages, published or not, and under a plain heading", () => {
    // Every level that holds pages is a place New page offers, whether its page
    // is up or not, and so is a plain heading (the group a deleted hub page
    // leaves).
    const about = entry({ label: "About", slug: "about" });
    const history = entry({ label: "A short history", slug: "about/history", parentId: about.id, published: false });
    const founders = entry({ label: "Founders", slug: "about/history/founders", parentId: history.id, published: false });
    const policies = entry({ label: "Policies", kind: "heading", slug: null, parentId: about.id });
    const privacy = entry({ label: "Data protection", slug: "about/data-protection", parentId: policies.id });
    const archive = entry({ label: "Archive", slug: "archive", published: false });
    const old = entry({ label: "Old news", slug: "archive/old-news", parentId: archive.id, published: false });
    const places = navPlacements([about, history, founders, policies, privacy, archive, old]);
    expect(places.map((p) => p.label)).toEqual(["The top menu", "About", "About → A short history", "About → Policies", "Archive", ORPHAN_GROUP]);
    // 🛑 A heading has no address, so it hands on its section's: the address
    // Move to… gives the same place (`placeAddress`), not the top level.
    const policiesPlace = places.find((p) => p.label === "About → Policies")!;
    expect(policiesPlace.path).toBe("about");
    expect(suggestAddress(policiesPlace.path, "Safeguarding")).toBe("about/safeguarding");
  });

  it("🛑 does not offer a CODE ROUTE that is not already a section", () => {
    // Contact, Find a therapist and Events are not offered as parents for a new
    // page. Filing the first page under one MAKES it a section —
    // `publicSections` says a menu item without children is not one — so the act
    // grows a whole sidebar onto a page the office cannot open in Harbour to see
    // what it did.
    const about = entry({ label: "About", slug: "about" });
    const approach = entry({ label: "The existential approach", slug: "about/existential-approach", parentId: about.id });
    const contact = entry({ label: "Contact", slug: "contact" });
    const find = entry({ label: "Find a therapist", slug: "find-a-therapist" });
    const events = entry({ label: "Events", slug: "events" });
    expect(navPlacements([about, approach, contact, find, events]).map((p) => p.label)).toEqual(["The top menu", "About", ORPHAN_GROUP]);
  });

  it("🛑 but a code route that ALREADY holds pages stays a place", () => {
    // /journal is a code route that carries editable pages (About the journal,
    // Information for contributors, Editorial board & readers). Excluding code
    // routes outright would take the Journal rail off the list of places a page
    // can go.
    const journal = entry({ label: "Journal", slug: "journal" });
    const about = entry({ label: "About the journal", slug: "about/publications/journal", parentId: journal.id });
    expect(navPlacements([journal, about]).map((p) => p.label)).toEqual(["The top menu", "Journal", ORPHAN_GROUP]);
  });

  it("🛑 does not offer the footer, whatever the footer holds", () => {
    // The footer is a list of LINKS on its own screen, so a new page is filed in
    // the top menu's tree and linked from Website → Footer.
    const about = entry({ label: "About", slug: "about" });
    const privacy = entry({ label: "Privacy", root: "footer", slug: "privacy" });
    const terms = entry({ label: "Terms", root: "footer", slug: "terms", position: 1 });
    const places = navPlacements([about, privacy, terms]);
    expect(places.map((p) => p.label)).toEqual(["The top menu", "About", ORPHAN_GROUP]);
  });

  it("🛑 offers \"Other pages\", last, for a page only the footer will link to", () => {
    // A footer-only page is New page, then Add link…, so it needs a place that
    // is in no menu. Last, because the Pages screen draws that heading after the
    // tree.
    const places = navPlacements([entry({ label: "About", slug: "about" })]);
    const none = places.at(-1)!;
    expect(none).toEqual({ id: NO_MENU_PLACEMENT, label: "Other pages", path: null, depth: 0 });
    // No place to suggest an address from, so it suggests one at the top level.
    expect(suggestAddress(none.path, "Donate")).toBe("donate");
  });
});

describe("the address a new page is offered", () => {
  it("puts a page under the place it is going", () => {
    expect(suggestAddress("about/governance", "Complaints policy")).toBe("about/governance/complaints-policy");
    expect(suggestAddress(null, "What we fund")).toBe("what-we-fund");
  });

  it("🛑 never suggests an address under a route the code owns", () => {
    // A suggested address must be one Create accepts: an address the server
    // answers with "/… is a developer page" empties the box.
    expect(suggestAddress("events", "How to book")).toBe("how-to-book");
    expect(suggestAddress("find-a-therapist", "What to expect")).toBe("what-to-expect");
    expect(suggestAddress("journal/issues", "Back numbers")).toBe("back-numbers");
    // 🛑 THE JOURNAL HOLDS PAGES ONE PART BELOW IT (lib/site-routes.ts,
    // SHARED_PREFIXES), so "Journal" suggests the address the office would expect.
    expect(suggestAddress("journal", "Reviewer's guidelines")).toBe("journal/reviewers-guidelines");
    expect(suggestAddress("journal/about", "Peer review")).toBe("journal/about/peer-review");
  });

  // The slug rule itself is tests/unit/slug.test.ts now — one function, shared
  // with the tier form. What is asserted here is that the DIALOG uses it.
  it("🛑 an apostrophe joins a word rather than splitting it", () => {
    expect(suggestAddress(null, "Reviewer's guidelines")).toBe("reviewers-guidelines");
    expect(suggestAddress("about", "Café notes")).toBe("about/cafe-notes");
    expect(suggestAddress("about", "  ")).toBe("");
  });
});

describe("utilityRuns: the second list follows the site's header and footer", () => {
  it("🛑 header left to right, then the footer in its order with Legal last, then what no menu holds", () => {
    const footer = [
      entry({ label: "About", root: "footer", position: 1 }),
      entry({ label: "Privacy", root: "footer", position: 2, required: true }),
      entry({ label: "Donate", root: "footer", position: 3 }),
      entry({ label: "Gift Aid", root: "footer", position: 4 }),
      entry({ label: "Terms", root: "footer", position: 5, required: true }),
    ];
    const rows = ["about/history", "terms", "search", "privacy", "donate", "contact", "gift-aid", "membership", "zine"].map((slug) => ({ slug }));
    const runs = utilityRuns(rows, footer).map((r) => [r.place, r.rows.map((x) => x.slug)]);
    expect(runs).toEqual([
      ["Header", ["search"]],
      // Donate is the header button's AND the footer's: listed once, at the first.
      ["Header button", ["membership", "donate"]],
      ["Footer", ["contact", "gift-aid", "privacy", "terms"]],
      ["Other pages", ["about/history", "zine"]],
    ]);
  });

  it("leaves out a run with nothing in it", () => {
    expect(utilityRuns([{ slug: "privacy" }], [entry({ label: "Privacy", root: "footer", required: true })]).map((r) => r.place)).toEqual(["Footer"]);
  });
});

describe("the Pages screen's top level mirrors the header", () => {
  // The beta's shape: the Circular is "Magazine" in the header AND a child of
  // About → Publications. About comes first in the menu.
  const about = entry({ label: "About", slug: "about" });
  const publications = entry({ label: "Publications", kind: "heading", slug: null, parentId: about.id });
  const circularNested = entry({ label: "Newsletter", slug: "the-newsletter", parentId: publications.id });
  const journal = entry({ label: "Journal", slug: "journal" });
  const magazine = entry({ label: "Magazine", slug: "the-newsletter" });
  const tree = [about, publications, circularNested, journal, magazine];
  const rows = [{ slug: "about" }, { slug: "the-newsletter" }, { slug: "journal" }];

  it("files a page held at the top level and nested at the top level, once", () => {
    const groups = groupPagesByTree(rows, tree);
    expect(groups.map((g) => g.label)).toEqual(["About", "Journal", "Magazine"]);
    const all = groups.flatMap((g) => g.rows.map((r) => r.row));
    expect(all.filter((r) => r.slug === "the-newsletter")).toHaveLength(1);
    expect(groups.find((g) => g.label === "Magazine")!.rows[0]!.depth).toBe(0);
  });

  it("gives every top-level entry that has a page its own group, in menu order", () => {
    const groups = groupPagesByTree(rows, tree);
    const tops = tree.filter((e) => e.root === "menu" && e.parentId === null && rows.some((r) => r.slug === e.slug));
    expect(groups.map((g) => g.key)).toEqual(tops.map((e) => e.id));
  });
});
