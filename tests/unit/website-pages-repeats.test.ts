import { describe, expect, it } from "vitest";

import { repeatedNavEntries, type NavTreeEntry } from "../../src/lib/site-nav.js";

const e = (id: string, parentId: string | null, position: number, slug: string | null): NavTreeEntry =>
  ({ id, root: "menu", parentId, position, kind: "page", pageId: null, slug, label: id }) as NavTreeEntry;

describe("Website → Pages lists a page once, and never loses a rail", () => {
  // About (with About as its first rail item) · Publications (links /journal)
  // · Journal (a rail: Read the journal, About the journal).
  const tree = [
    e("about", null, 0, "about"),
    e("about-first", "about", 0, "about"),
    e("history", "about", 1, "about/history"),
    e("publications", null, 1, "about/publications"),
    e("pub-journal", "publications", 0, "journal"),
    e("journal", null, 2, "journal"),
    e("read", "journal", 0, "journal"),
    e("journal-about", "journal", 1, "journal/about"),
  ];

  it("keeps the section's row, rail and all, and drops the leaves that repeat its address", () => {
    expect([...repeatedNavEntries(tree)].sort()).toEqual(["about-first", "pub-journal", "read"]);
  });

  it("drops a later leaf that repeats an earlier one", () => {
    const twice = [e("a", null, 0, "contact"), e("b", null, 1, "contact")];
    expect([...repeatedNavEntries(twice)]).toEqual(["b"]);
  });

  it("never drops a top-level entry for a page that is also nested earlier (Magazine)", () => {
    const beta = [
      e("about", null, 0, "about"),
      e("publications", "about", 0, "about/publications"),
      e("circular-nested", "publications", 0, "the-newsletter"),
      e("journal", null, 1, "journal"),
      e("magazine", null, 2, "the-newsletter"),
    ];
    expect([...repeatedNavEntries(beta)]).toEqual(["circular-nested"]);
  });

  it("every top-level entry is drawn unless an earlier top-level entry has its address", () => {
    const beta = [
      e("about", null, 0, "about"),
      e("x", "about", 0, "the-newsletter"),
      e("magazine", null, 1, "the-newsletter"),
      e("heading", null, 2, null),
      e("dup", null, 3, "the-newsletter"),
    ];
    const repeats = repeatedNavEntries(beta);
    const dropped = beta.filter((m) => m.parentId === null && repeats.has(m.id)).map((m) => m.id);
    expect(dropped).toEqual(["dup"]);
  });
});
