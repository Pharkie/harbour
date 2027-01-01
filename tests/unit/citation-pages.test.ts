import { describe, expect, it } from "vitest";

import { buildCitations, type CitationMeta } from "../../src/lib/citation.js";

// Page ranges in the six citation formats.
//
// 🛑 WHY THIS IS ITS OWN FILE. A reference without its page range is
// incomplete: a reader cannot find the article in the printed issue. Each
// style places the range its own way, and getting one wrong produces a
// reference that looks right and is not.
//
// The expectations below follow each style's own manual: APA and Chicago and
// Harvard use an en dash, MLA a hyphen, BibTeX a double hyphen, and RIS splits
// the range across SP and EP. "p." for a single page, "pp." for a range, where
// the style uses a label at all.
//
// Six of the 1,422 real articles have NO usable range, so the absent case is
// pinned as hard as the present one — that is the one that ships broken.

const base: CitationMeta = {
  title: "Estuaries and Existential Psychotherapy",
  authors: ["Anna C. Rétvári"],
  journal: "Existential Analysis",
  year: 2026,
  volume: 37,
  issue: 2,
  firstPage: 259,
  lastPage: 273,
  doi: "10.5555/1xaqm393",
};

describe("a full page range", () => {
  const c = buildCitations(base);

  it("APA puts it after the volume(issue), en dash, no label", () => {
    expect(c.APA).toContain("Existential Analysis, 37(2), 259–273.");
  });

  it("Chicago puts it after a colon", () => {
    expect(c.Chicago).toContain("Existential Analysis 37 (2): 259–273.");
  });

  it("Harvard labels it pp.", () => {
    expect(c.Harvard).toContain("Existential Analysis, 37(2), pp. 259–273.");
  });

  it("MLA labels it pp. and uses a hyphen", () => {
    expect(c.MLA).toContain("2026, pp. 259-273.");
  });

  it("BibTeX uses the double hyphen its format expects", () => {
    expect(c.BibTeX).toContain("pages = {259--273}");
  });

  it("RIS splits it across SP and EP", () => {
    expect(c.RIS).toContain("SP  - 259");
    expect(c.RIS).toContain("EP  - 273");
  });
});

describe("a single page", () => {
  // Real: several editorials in this corpus are one page.
  const c = buildCitations({ ...base, firstPage: 1, lastPage: 1 });

  it("says p., not pp., where the style uses a label", () => {
    expect(c.Harvard).toContain(", p. 1.");
    expect(c.Harvard).not.toContain("pp. 1");
    expect(c.MLA).toContain("p. 1.");
  });

  it("prints the number once rather than as a range", () => {
    expect(c.APA).toContain("37(2), 1.");
    expect(c.BibTeX).toContain("pages = {1}");
    expect(c.RIS).toContain("SP  - 1");
    // An EP equal to SP is noise, and some tools render it as "1-1".
    expect(c.RIS).not.toContain("EP  -");
  });
});

describe("no page range at all", () => {
  // 🛑 The case that matters. Six real articles have no usable first page, and
  // four more have a first page but no usable last one — a citation must read
  // correctly rather than printing a stray "pp. " or a dangling comma.
  const none = buildCitations({ ...base, firstPage: null, lastPage: null });

  it("omits the pages cleanly in every format", () => {
    expect(none.APA).toContain("Existential Analysis, 37(2).");
    expect(none.Chicago).toContain("Existential Analysis 37 (2).");
    expect(none.Harvard).toContain("Existential Analysis, 37(2).");
    expect(none.MLA).toContain("no. 2, 2026.");
    expect(none.BibTeX).not.toContain("pages");
    expect(none.RIS).not.toContain("SP  -");
  });

  it("leaves no orphaned punctuation or label anywhere", () => {
    for (const [format, text] of Object.entries(none)) {
      expect(text, format).not.toMatch(/pp?\.\s*$/m);
      expect(text, format).not.toMatch(/,\s*\./);
      expect(text, format).not.toMatch(/:\s*\./);
      expect(text, format).not.toContain("undefined");
      expect(text, format).not.toContain("null");
    }
  });

  it("still renders when only the first page survived the plausibility check", () => {
    // "All the lonely people…" records 168–22; the 22 is refused, the 168 kept.
    const partial = buildCitations({ ...base, firstPage: 168, lastPage: null });
    expect(partial.APA).toContain("37(2), 168.");
    expect(partial.RIS).toContain("SP  - 168");
    expect(partial.RIS).not.toContain("EP  -");
  });
});

describe("author names", () => {
  // The family name is the last word of the stored name, not everything after
  // the first: "Anna C. Rétvári" is Rétvári, never "C. Rétvári".
  const c = buildCitations({ ...base, authors: ["Anna C. Rétvári", "Piet R.S. Vang"] });

  it("APA and Harvard give the family name and every initial", () => {
    expect(c.APA.startsWith("Rétvári, A. C., & Vang, P. R. S. (2026).")).toBe(true);
    expect(c.Harvard.startsWith("Rétvári, A. C. and Vang, P. R. S. (2026)")).toBe(true);
  });

  it("Chicago and MLA put the first author's family name first", () => {
    expect(c.Chicago.startsWith("Rétvári, Anna C., and Piet R.S. Vang. 2026.")).toBe(true);
    expect(c.MLA.startsWith("Rétvári, Anna C., and Piet R.S. Vang.")).toBe(true);
  });

  it("BibTeX and RIS carry the family name, and key on it", () => {
    expect(c.BibTeX).toContain("author = {Rétvári, Anna C. and Vang, Piet R.S.}");
    expect(c.RIS).toContain("AU  - Vang, Piet R.S.");
  });
});
