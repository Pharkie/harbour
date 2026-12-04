import { describe, expect, it } from "vitest";

import { COUNTRIES, COUNTRY_MAX, canonicalCountry, countryCode, isUKCountry, searchCountries, storedCountry } from "../../src/lib/countries.js";

describe("canonicalCountry", () => {
  it("resolves ISO alpha-2 codes from the legacy export to canonical names", () => {
    expect(canonicalCountry("GR")).toBe("Greece");
    expect(canonicalCountry("au")).toBe("Australia"); // case-insensitive
    expect(canonicalCountry("PT")).toBe("Portugal");
    expect(canonicalCountry("SG")).toBe("Singapore");
    expect(canonicalCountry("CA")).toBe("Canada");
  });

  it("folds UK + USA aliases to one canonical spelling", () => {
    for (const v of ["UK", "uk", "U.K.", "England", "Scotland", "Great Britain", "GB"]) {
      expect(canonicalCountry(v)).toBe("United Kingdom");
    }
    for (const v of ["USA", "U.S.A.", "America", "US"]) {
      expect(canonicalCountry(v)).toBe("United States");
    }
  });

  it("maps an already-spelled-out country to itself (any case)", () => {
    expect(canonicalCountry("Italy")).toBe("Italy");
    expect(canonicalCountry("greece")).toBe("Greece");
  });

  it("resolves the specific non-code values from the legacy export", () => {
    // A bare city mapped to its country; a Crown-Dependency region kept as a
    // recognised place (both appeared raw in the real WP data).
    expect(canonicalCountry("Las Vegas")).toBe("United States");
    expect(canonicalCountry("Channel Islands")).toBe("Channel Islands");
    expect(COUNTRIES).toContain("Channel Islands");
  });

  it("keeps a still-unrecognised value trimmed rather than dropping or UK-defaulting it", () => {
    expect(canonicalCountry("Someplace Nowhere")).toBe("Someplace Nowhere");
    expect(canonicalCountry("")).toBe("");
    expect(canonicalCountry(null)).toBe("");
  });
});

/**
 * 🛑 ONE WRITER FOR `members.country`. With two, a member editing their own
 * profile through `canonicalCountry` stores "UK" as "United Kingdom" while the
 * office editing the same member in People stores the string as typed. The
 * Country facet, the map's grouping and the Members-by-country report all
 * group on this column, so one person would be filed under two headings
 * depending on who last touched the record.
 */
describe("storedCountry", () => {
  it("gives both writers the same answer for the same typing", () => {
    expect(storedCountry("UK")).toBe("United Kingdom");
    expect(storedCountry("  england  ")).toBe("United Kingdom");
    expect(storedCountry("gr")).toBe("Greece");
  });

  it("is null for nothing at all, which is what the column holds", () => {
    // Not "": the facet counts distinct values and an empty string is a heading.
    expect(storedCountry("")).toBeNull();
    expect(storedCountry("   ")).toBeNull();
    expect(storedCountry(null)).toBeNull();
    expect(storedCountry(undefined)).toBeNull();
  });

  it("keeps an unrecognised place rather than dropping it, and caps a paste", () => {
    expect(storedCountry("Someplace Nowhere")).toBe("Someplace Nowhere");
    expect(storedCountry("x".repeat(COUNTRY_MAX + 50))).toHaveLength(COUNTRY_MAX);
  });

  it("isUKCountry tracks the canonical UK regardless of how it was written", () => {
    expect(isUKCountry("GB")).toBe(true);
    expect(isUKCountry("scotland")).toBe(true);
    expect(isUKCountry("Greece")).toBe(false);
    expect(isUKCountry("")).toBe(false);
  });

  it("type-ahead search matches names and aliases, prefix first", () => {
    // Alias matching: "brit"/"england" → United Kingdom, "amer" → United States.
    expect(searchCountries("brit")).toContain("United Kingdom");
    expect(searchCountries("england")).toContain("United Kingdom");
    expect(searchCountries("amer")).toContain("United States");
    // Prefix beats substring: "ire" surfaces Ireland at the top.
    expect(searchCountries("ire")[0]).toBe("Ireland");
    // Caps the result count and returns the lead slice for an empty query.
    expect(searchCountries("", 5)).toHaveLength(5);
    expect(searchCountries("zzzznope")).toEqual([]);
  });

  it("exposes a picker list led by United Kingdom then Ireland", () => {
    expect(COUNTRIES[0]).toBe("United Kingdom");
    expect(COUNTRIES[1]).toBe("Ireland");
    expect(new Set(COUNTRIES).size).toBe(COUNTRIES.length); // no duplicates
  });
});

describe("countryCode", () => {
  it("gives the ISO alpha-2 code members.csv carries beside the name, after canonicalising", () => {
    expect(countryCode("United Kingdom")).toBe("GB");
    expect(countryCode("britain")).toBe("GB");
    expect(countryCode("Greece")).toBe("GR");
  });

  it("is blank for a place that is not an ISO country, rather than guessing", () => {
    expect(countryCode("Channel Islands")).toBe("");
    expect(countryCode(null)).toBe("");
  });
});
