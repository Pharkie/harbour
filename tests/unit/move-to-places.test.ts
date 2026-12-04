import { describe, expect, it } from "vitest";

import { placesFor } from "../../src/admin/WebsiteMenu";
import { navEntryHolds, type NavTreeEntry } from "../../src/lib/site-nav";

// Where Move to… offers to put a row. "Read the journal" and "All issues" are
// the Journal rail's links to pages the code draws, so the picker must not
// offer them as places. A code route below the top level holds nothing; at the
// top level it is a section, or becomes one.

let position = 0;
const row = (id: string, kind: NavTreeEntry["kind"], slug: string | null, label: string, parentId: string | null = null): NavTreeEntry => ({
  id,
  root: "menu",
  parentId,
  position: position++,
  kind,
  pageId: kind === "page" ? `p-${id}` : null,
  slug,
  label,
  required: false,
  published: true,
});

// The seeded menu, cut down to one of each shape.
const tree: NavTreeEntry[] = [
  row("about", "page", "about", "About"),
  row("history", "page", "about/history", "A short history", "about"),
  row("governance", "page", "about/governance", "Governance", "about"),
  row("committee", "route", "committee", "Committee", "governance"),
  row("pcpb", "page", "about/governance/pcpb-submission", "Submission to the Psychotherapy Commission", "governance"),
  row("fat", "route", "find-a-therapist", "Find a therapist"),
  row("journal", "route", "journal", "Journal"),
  row("read", "route", "journal", "Read the journal", "journal"),
  row("issues", "route", "journal/issues", "All issues", "journal"),
  row("jabout", "page", "journal/about", "About the journal", "journal"),
  row("contact", "route", "contact", "Contact"),
];
const byId = (id: string): NavTreeEntry => tree.find((e) => e.id === id)!;
const labels = (entry: NavTreeEntry | null): string[] => placesFor(tree, entry).map((p) => p.label);

describe("navEntryHolds", () => {
  it("a code route inside a section holds nothing", () => {
    expect(navEntryHolds(byId("read"))).toBe(false);
    expect(navEntryHolds(byId("issues"))).toBe(false);
    expect(navEntryHolds(byId("committee"))).toBe(false);
  });

  it("a code route at the top level is a section, or becomes one", () => {
    expect(navEntryHolds(byId("journal"))).toBe(true);
    expect(navEntryHolds(byId("fat"))).toBe(true);
    expect(navEntryHolds(byId("contact"))).toBe(true);
  });

  it("a page and a heading hold pages wherever they sit", () => {
    expect(navEntryHolds(byId("governance"))).toBe(true);
    expect(navEntryHolds(byId("jabout"))).toBe(true);
    expect(navEntryHolds({ kind: "heading", parentId: "about" })).toBe(true);
  });
});

describe("Move to…'s places", () => {
  it("🛑 does not offer the Journal's code rows", () => {
    const places = labels(byId("history"));
    expect(places).not.toContain("Top menu → Journal → Read the journal");
    expect(places).not.toContain("Top menu → Journal → All issues");
    // The Journal itself, and the page inside it, still are.
    expect(places).toContain("Top menu → Journal");
    expect(places).toContain("Top menu → Journal → About the journal");
  });

  it("does not offer a code row anywhere else in the tree", () => {
    // Committee, one level up, is two deep: a leaf fits under it by depth, so
    // only the rule keeps it out.
    const moved: NavTreeEntry[] = tree.map((e) => (e.id === "committee" ? { ...e, parentId: "about" } : e));
    const places = placesFor(moved, moved.find((e) => e.id === "history")!).map((p) => p.label);
    expect(places).not.toContain("Top menu → About → Committee");
    expect(places).toContain("Top menu → About → Governance");
  });

  it("keeps every top-level code route, which is a section or can become one", () => {
    const places = labels(byId("pcpb"));
    expect(places).toEqual(expect.arrayContaining(["Top menu → Find a therapist", "Top menu → Journal", "Top menu → Contact"]));
  });

  it("gives Add to menu… the same list", () => {
    const places = labels(null);
    expect(places).not.toContain("Top menu → Journal → Read the journal");
    expect(places).not.toContain("Top menu → Journal → All issues");
    expect(places).toContain("Top menu → Journal → About the journal");
  });
});
