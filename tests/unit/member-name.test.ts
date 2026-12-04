import { describe, expect, it } from "vitest";

import { certificateName, hasDistinctLegalName, nameOf, splitLegacyName, withoutTitle } from "../../src/lib/member-name.js";

// Design §75, refined by §82. The cases here are the ones that MADE the split:
// each is a real shape of person that `first_name` / `last_name` gets wrong, and
// the Society's own business is not guessing things about people from names.
describe("nameOf — one field, with the dying pair as a fallback", () => {
  it("prefers the one field", () => {
    expect(nameOf({ fullName: "Ursula K. Le Guin", firstName: "Ursula", lastName: "Guin" })).toBe("Ursula K. Le Guin");
  });

  it("falls back to the pair while full_name is still being backfilled", () => {
    // 🛑 This is what makes the sweep possible one file at a time, and what lets
    // full_name stay nullable through the expand phase (see the migration).
    expect(nameOf({ fullName: null, firstName: "Jane", lastName: "Smith" })).toBe("Jane Smith");
    expect(nameOf({ fullName: "   ", firstName: "Jane", lastName: "Smith" })).toBe("Jane Smith");
  });

  it("handles a mononym from either side", () => {
    // Stored today as a first name and an empty last name — which the pair
    // renders as "Prince " with a trailing space at every call site that
    // interpolates it.
    expect(nameOf({ firstName: "Prince", lastName: "" })).toBe("Prince");
    expect(nameOf({ fullName: "Prince" })).toBe("Prince");
  });

  it("returns empty rather than a stray space when nothing is held", () => {
    expect(nameOf({})).toBe("");
    expect(nameOf({ firstName: "", lastName: "" })).toBe("");
  });
});

describe("splitLegacyName — WRITE-ONLY, and lossy on purpose", () => {
  it("splits on the LAST space, which is the assumption §75 rejects", () => {
    // Kept as a test rather than a comment because the wrongness is the reason
    // the function is write-only: "Le Guin" is one family name and this gets it
    // wrong. Nothing may display either half.
    expect(splitLegacyName("Ursula K. Le Guin")).toEqual({ firstName: "Ursula K. Le", lastName: "Guin" });
  });

  it("gives a mononym an empty last name, which is what those rows already hold", () => {
    expect(splitLegacyName("Prince")).toEqual({ firstName: "Prince", lastName: "" });
  });

  it("survives empty and whitespace input", () => {
    expect(splitLegacyName("")).toEqual({ firstName: "", lastName: "" });
    expect(splitLegacyName("   ")).toEqual({ firstName: "", lastName: "" });
  });

  it("collapses runs of whitespace rather than producing empty parts", () => {
    expect(splitLegacyName("Jane   Smith")).toEqual({ firstName: "Jane", lastName: "Smith" });
  });

  it("never makes a title the first name: it is what a letter opens \"Dear\" with", () => {
    expect(splitLegacyName("Dr Ada Nkemelu")).toEqual({ firstName: "Ada", lastName: "Nkemelu" });
    expect(splitLegacyName("Prof. Tomas Bauer")).toEqual({ firstName: "Tomas", lastName: "Bauer" });
  });
});

describe("withoutTitle — one leading title off, for a first name or initials", () => {
  it("takes off each title, with or without a full stop, in any case", () => {
    for (const t of ["Dr", "Prof", "Professor", "Mr", "Mrs", "Ms", "Miss", "Mx", "Revd", "Rev", "DR.", "prof.", "Rev."]) {
      expect(withoutTitle(`${t} Ada Nkemelu`), t).toBe("Ada Nkemelu");
    }
  });

  it("takes off only a whole leading word, and only one", () => {
    expect(withoutTitle("Drew Barrymore")).toBe("Drew Barrymore");
    expect(withoutTitle("Missy Elliott")).toBe("Missy Elliott");
    expect(withoutTitle("Ada Nkemelu Dr")).toBe("Ada Nkemelu Dr");
    expect(withoutTitle("Rev Dr Ada Nkemelu")).toBe("Dr Ada Nkemelu");
  });

  it("leaves a title that is the whole name, and tidies spaces", () => {
    expect(withoutTitle("Dr")).toBe("Dr");
    expect(withoutTitle("  Dr   Ada  Nkemelu ")).toBe("Ada Nkemelu");
    expect(withoutTitle("")).toBe("");
  });
});

describe("hasDistinctLegalName — a minority distinction is a disclosure, not a field", () => {
  it("is false when absent, which is the normal state", () => {
    expect(hasDistinctLegalName({ fullName: "Jane Smith" })).toBe(false);
    expect(hasDistinctLegalName({ fullName: "Jane Smith", legalName: "" })).toBe(false);
    expect(hasDistinctLegalName({ fullName: "Jane Smith", legalName: "   " })).toBe(false);
  });

  it("is false when it is merely a copy of the name", () => {
    // Stored as a duplicate by an older form, or typed identically. Showing a
    // "Legal name" row that repeats the name above it is the noise §82 cut.
    expect(hasDistinctLegalName({ fullName: "Jane Smith", legalName: "Jane Smith" })).toBe(false);
    expect(hasDistinctLegalName({ fullName: "Jane Smith", legalName: "  JANE SMITH " })).toBe(false);
  });

  it("is true when it is genuinely a different fact", () => {
    expect(hasDistinctLegalName({ fullName: "Alex Rivers", legalName: "Alexandra Rivers" })).toBe(true);
  });

  it("compares against the RESOLVED name, not just full_name", () => {
    // A row still on the dying pair must not report every legal name as distinct.
    expect(hasDistinctLegalName({ firstName: "Jane", lastName: "Smith", legalName: "Jane Smith" })).toBe(false);
  });
});

describe("certificateName — §76, the regulator's name, not the everyday one", () => {
  it("prints the legal name where there is one", () => {
    // A CPD certificate is EVIDENCE AT RE-REGISTRATION, so it has to match what
    // UKCP holds rather than the name the member goes by.
    expect(certificateName({ fullName: "Alex Rivers", legalName: "Alexandra Rivers" })).toBe("Alexandra Rivers");
  });

  it("falls back to the ordinary name, which covers most members", () => {
    expect(certificateName({ fullName: "Jane Smith" })).toBe("Jane Smith");
    expect(certificateName({ fullName: "Jane Smith", legalName: "  " })).toBe("Jane Smith");
  });

  it("still works for a member whose row is on the dying pair", () => {
    expect(certificateName({ firstName: "Jane", lastName: "Smith" })).toBe("Jane Smith");
  });
});
