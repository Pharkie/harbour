import { describe, expect, it } from "vitest";

import { tierSlugFromName } from "../../src/lib/membership-tiers.js";
import { suggestAddress } from "../../src/lib/site-page-tree.js";
import { slugFromName } from "../../src/lib/slug.js";

/**
 * 🛑 ONE SLUG RULE FOR EVERY BOX THAT FILLS ITSELF.
 *
 * "New page" and "Add a tier" are the same interaction — type a name, watch an
 * address appear — so they share one rule. An apostrophe closes up: *Student's
 * tier* is `students-tier`, not `student-s-tier`, which the Society would
 * otherwise carry in `/join?tier=…` for the life of the tier. The only real
 * difference between the two boxes is a 60-character cap, and that is a
 * parameter.
 */
describe("slugFromName", () => {
  it("🛑 closes an apostrophe up rather than splitting the word", () => {
    expect(slugFromName("Reviewer's guidelines")).toBe("reviewers-guidelines");
    // Curly too — it is what a word processor and an iPhone both produce, so it
    // is the one that actually arrives in the box.
    expect(slugFromName("Reviewer’s guidelines")).toBe("reviewers-guidelines");
  });

  it("folds accents rather than dropping the letter", () => {
    expect(slugFromName("Café notes")).toBe("cafe-notes");
    expect(slugFromName("Ada Lindqvist Bursary Fund")).toBe("ada-lindqvist-bursary-fund");
  });

  it("takes everything else down to single hyphens, and trims them", () => {
    expect(slugFromName("  Policy documents — 2026  ")).toBe("policy-documents-2026");
    expect(slugFromName("!!!")).toBe("");
    expect(slugFromName("  ")).toBe("");
  });

  it("caps only when asked, and never ends on the hyphen the cut leaves", () => {
    const long = "Supervision and continuing professional development for members";
    expect(slugFromName(long)).toBe("supervision-and-continuing-professional-development-for-members");
    // 60 lands mid-word, and the cut is blunt on purpose — a slug is an
    // identifier, not a sentence, and truncating to the last whole word would
    // make two names that differ only past the cap collide.
    expect(slugFromName(long, 60)).toBe("supervision-and-continuing-professional-development-for-memb");
    // Landing ON a hyphen must not leave one dangling: 56 cuts at "…-for-".
    expect(slugFromName(long, 56)).toBe("supervision-and-continuing-professional-development-for");
  });
});

describe("the two screens that share it", () => {
  it("🛑 the tier form: Student's tier is students-tier, not student-s-tier", () => {
    expect(tierSlugFromName("Student's tier")).toBe("students-tier");
    expect(tierSlugFromName("Student’s tier")).toBe("students-tier");
  });

  it("caps a tier slug at 60 characters, which a page's address is not", () => {
    const long = "Supervision and continuing professional development for members";
    expect(tierSlugFromName(long)).toBe("supervision-and-continuing-professional-development-for-memb");
    expect(suggestAddress(null, long)).toBe("supervision-and-continuing-professional-development-for-members");
  });

  it("🛑 the new-page dialog: the same apostrophe, the same answer", () => {
    expect(suggestAddress(null, "Reviewer's guidelines")).toBe("reviewers-guidelines");
  });
});
