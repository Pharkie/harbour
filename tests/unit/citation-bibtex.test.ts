import { describe, expect, it } from "vitest";

import { buildCitations, type CitationMeta } from "../../src/lib/citation.js";

// BibTeX's name order and its braces: a reference manager reads the copied
// entry, so a suffix in the wrong slot or a stray brace corrupts it silently.
const base: CitationMeta = {
  title: "Letter from Birmingham Jail",
  authors: ["Martin Luther King Jr.", "Edda van Doorne"],
  journal: "Existential Analysis",
  year: 2026,
  volume: 37,
  issue: 2,
  firstPage: 1,
  lastPage: 9,
  doi: null,
};
const field = (bib: string, name: string) => bib.match(new RegExp(`^  ${name} = \\{(.*)\\},?$`, "m"))?.[1];

describe("BibTeX entry", () => {
  it("puts a suffix in BibTeX's middle slot, Last, Jr, First", () => {
    const { BibTeX, Chicago } = buildCitations(base);
    expect(field(BibTeX, "author")).toBe("King, Jr., Martin Luther and van Doorne, Edda");
    // The other styles keep "Last, First, Suffix".
    expect(Chicago.startsWith("King, Martin Luther, Jr.")).toBe(true);
  });

  it("keeps balanced braces, BibTeX's own grouping", () => {
    expect(field(buildCitations({ ...base, title: "On {Dasein}" }).BibTeX, "title")).toBe("On {Dasein}");
  });

  it("writes an unbalanced brace as text, so it cannot close the field", () => {
    const bib = buildCitations({ ...base, title: "A {B} C}, x = {y", authors: ["Ann {Smith"] }).BibTeX;
    expect(field(bib, "title")).toBe("A \\textbraceleft{}B\\textbraceright{} C\\textbraceright{}, x = \\textbraceleft{}y");
    expect(field(bib, "author")).toBe("\\textbraceleft{}Smith, Ann");
    expect(bib.split("\n").filter((l) => l.startsWith("  ")).map((l) => l.split(" = ")[0]!.trim())).toEqual(["author", "title", "journal", "year", "volume", "number", "pages"]);
  });
});
