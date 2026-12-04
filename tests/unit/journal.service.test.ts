import { describe, expect, it } from "vitest";

import { authorList } from "../../src/services/journal.js";

// Pure byline/citation helpers from the journal service. The query functions
// hit the DB and aren't unit-tested here; this pins the name formatting that
// feeds both the table of contents and the APA citation export.

describe("authorList (APA-style)", () => {
  it("formats one author", () => {
    expect(authorList(["Olumide Adesina"])).toBe("Adesina, O.");
  });

  it("joins two authors with an ampersand", () => {
    expect(authorList(["Olumide Adesina", "Jay Bardwell"])).toBe("Adesina, O., & Bardwell, J.");
  });

  it("comma-separates three-plus with an ampersand before the last", () => {
    expect(authorList(["Olumide Adesina", "Jay Bardwell", "Michelle Kosch"])).toBe(
      "Adesina, O., Bardwell, J., & Kosch, M.",
    );
  });

  it("splits a name with middle names or initials at the last word", () => {
    expect(authorList(["Amir Ivo Tarsha"])).toBe("Tarsha, A. I.");
    expect(authorList(["Paul T.P. Wong"])).toBe("Wong, P. T. P.");
    expect(authorList(["Edda van Doorne"])).toBe("van Doorne, E.");
  });

  it("gives a single-word name no initial", () => {
    expect(authorList(["ChatGPT"])).toBe("ChatGPT");
  });

  it("returns empty for no authors", () => {
    expect(authorList([])).toBe("");
  });
});
