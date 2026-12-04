import { describe, expect, it } from "vitest";

import { joinAddress, leafOf, placeAddress, planAddresses, type AddressNode } from "../../src/lib/page-address.js";

// A page's address follows where it sits in the top menu.
// `planAddresses` is the one derivation: the Move to… dialog shows its answer
// and the service writes it (services/site-nav.ts, services/site-pages.ts).

const route = (id: string, slug: string, parentId: string | null = null): AddressNode => ({ id, parentId, kind: "route", pageId: null, slug });
const page = (id: string, slug: string, parentId: string | null = null): AddressNode => ({ id, parentId, kind: "page", pageId: `p-${id}`, slug });
const heading = (id: string, parentId: string | null = null): AddressNode => ({ id, parentId, kind: "heading", pageId: null, slug: null });

// A small copy of the real tree: About (a page) with Governance under it, the
// Journal (a code route) with its three pages, Events (a code route).
const tree: AddressNode[] = [
  page("about", "about"),
  page("governance", "about/governance", "about"),
  page("constitution", "constitution", "governance"),
  route("committee", "committee", "governance"),
  page("policies", "about/governance/policies", "governance"),
  heading("group", "about"),
  page("grouped", "about/grouped", "group"),
  route("journal", "journal"),
  route("read", "journal", "journal"),
  page("contributors", "for-contributors", "journal"),
  route("events", "events"),
  page("contact-us", "contact-us"),
];

describe("where a page lives", () => {
  it("is the place's address plus the page's own last part", () => {
    expect(leafOf("about/publications/editorial-board")).toBe("editorial-board");
    expect(leafOf("bursary")).toBe("bursary");
    expect(joinAddress("journal", "for-contributors")).toBe("journal/for-contributors");
    expect(joinAddress("", "bursary")).toBe("bursary");
  });

  it("takes a place's address from the nearest entry above that has one", () => {
    expect(placeAddress(tree, null)).toBe("");
    expect(placeAddress(tree, "journal")).toBe("journal");
    expect(placeAddress(tree, "governance")).toBe("about/governance");
    // A heading has no address; what sits under it takes About's.
    expect(placeAddress(tree, "group")).toBe("about");
  });

  it("🛑 goes to the top level under an address the code owns", () => {
    // /events/<anything> is an event, so a page filed under Events cannot live
    // there. New page suggests the same (`suggestAddress`).
    expect(joinAddress("events", "how-to-book")).toBe("how-to-book");
    expect(joinAddress("find-a-therapist", "what-to-expect")).toBe("what-to-expect");
    expect(joinAddress("journal/issues", "x")).toBe("x");
    expect(joinAddress("directory", "x")).toBe("x");
  });

  it("🛑 keeps the place's address when only the one address is taken, so the move is refused, not misfiled", () => {
    // `/about/news/bulletin-content` forwards to the bulletin guideline (MOVES).
    // Dropping the parent for that one taken address would misfile a page moved
    // into News at `/bulletin-content`; the service refuses it with a sentence
    // instead, the way it refuses an address another page holds.
    expect(joinAddress("about/news", "bulletin-content")).toBe("about/news/bulletin-content");
    expect(joinAddress("journal", "archive-checker")).toBe("journal/archive-checker");
  });
});

describe("what a move changes", () => {
  it("moves a page into the Journal, to /journal/<its last part>", () => {
    expect(planAddresses(tree, "contact-us", "journal")).toEqual([{ pageId: "p-contact-us", from: "contact-us", to: "journal/contact-us" }]);
  });

  it("moves a page to the top level", () => {
    expect(planAddresses(tree, "policies", null)).toEqual([{ pageId: "p-policies", from: "about/governance/policies", to: "policies" }]);
  });

  it("🛑 takes the pages under it along, each keeping its own last part", () => {
    // Governance into the Journal: its pages follow, INCLUDING one whose
    // address was never under Governance's (/constitution), because the rule is
    // where a page sits. The code route under it (Committee) keeps its address.
    expect(planAddresses(tree, "governance", "journal")).toEqual([
      { pageId: "p-governance", from: "about/governance", to: "journal/governance" },
      { pageId: "p-constitution", from: "constitution", to: "journal/governance/constitution" },
      { pageId: "p-policies", from: "about/governance/policies", to: "journal/governance/policies" },
    ]);
  });

  it("carries pages under a heading with the page above the heading", () => {
    const moved = planAddresses([...tree, page("hub", "hub"), { ...heading("h2", "hub") }, page("leaf", "hub/leaf", "h2")], "hub", "journal");
    expect(moved).toEqual([
      { pageId: "p-hub", from: "hub", to: "journal/hub" },
      { pageId: "p-leaf", from: "hub/leaf", to: "journal/hub/leaf" },
    ]);
  });

  it("changes nothing when the address would not change", () => {
    // /for-contributors is already at the top level's address.
    expect(planAddresses(tree, "contributors", null)).toEqual([]);
    // Under the Journal, or under "Read the journal" (the route /journal again),
    // a page already at /journal/… stays where it is.
    const settled = tree.map((n) => (n.id === "contributors" ? { ...n, slug: "journal/for-contributors" } : n));
    expect(planAddresses(settled, "contributors", "journal")).toEqual([]);
    expect(planAddresses(settled, "contributors", "read")).toEqual([]);
  });

  it("🛑 re-addresses nothing when a SECTION moves: a code route's address never changes", () => {
    expect(planAddresses(tree, "journal", "about")).toEqual([]);
  });

  it("🛑 never moves a field page, whose words are read by its address", () => {
    // /about is read by `getPageFields`; moving it would lose its words.
    // Nothing under it moves either, because its address did not.
    const withField = [...tree, page("home-ish", ""), page("under-home", "under-home", "home-ish")];
    expect(planAddresses(withField, "home-ish", "journal")).toEqual([]);
  });

  it("🛑 moves nothing when the page is in the menu twice: one of the two is a link", () => {
    // About is a section and the first link of its own rail.
    const twice = [...tree, { id: "about-self", parentId: "about", kind: "page", pageId: "p-about", slug: "about" }];
    expect(planAddresses(twice, "about-self", "journal")).toEqual([]);
    // And a page under a moving page, that also sits elsewhere, stays put.
    const shared = [...tree, { id: "constitution-too", parentId: "journal", kind: "page", pageId: "p-constitution", slug: "constitution" }];
    expect(planAddresses(shared, "governance", null).map((c) => c.pageId)).toEqual(["p-governance", "p-policies"]);
  });

  it("uses the address somebody chose, and the pages under it follow that", () => {
    // The editor's own "Change": only the last part is typed.
    expect(planAddresses(tree, "governance", "about", { startSlug: "about/running-the-society" })).toEqual([
      { pageId: "p-governance", from: "about/governance", to: "about/running-the-society" },
      { pageId: "p-constitution", from: "constitution", to: "about/running-the-society/constitution" },
      { pageId: "p-policies", from: "about/governance/policies", to: "about/running-the-society/policies" },
    ]);
  });
});
