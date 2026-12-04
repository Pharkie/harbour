import { describe, expect, it } from "vitest";

import { matchesAllTerms, matchesName, nameHaystack, searchTerms } from "../../src/lib/directory-search.js";

// The rules the one search box runs on, in the one place all three of its
// users read from: the server-side filter, the page's instant filter, and the
// name-before-geocode gate.

describe("searchTerms", () => {
  it("splits on whitespace and lowercases", () => {
    expect(searchTerms("Alan Knowles")).toEqual(["alan", "knowles"]);
    expect(searchTerms("  Alan   Knowles  ")).toEqual(["alan", "knowles"]);
  });

  it("is empty for an empty query, which means 'no constraint'", () => {
    expect(searchTerms("")).toEqual([]);
    expect(searchTerms("   ")).toEqual([]);
  });
});

describe("matchesAllTerms", () => {
  // Testing every field against the whole query, a full name matches nothing:
  // no single field holds "Alan Knowles".
  it("matches a full name spread across separate fields", () => {
    const haystack = "Alan Knowles London, UK United Kingdom UKCP";
    expect(matchesAllTerms(haystack, searchTerms("Alan Knowles"))).toBe(true);
  });

  it("does not care about word order", () => {
    expect(matchesAllTerms("Alan Knowles London", searchTerms("Knowles Alan"))).toBe(true);
  });

  it("requires EVERY term, not any", () => {
    expect(matchesAllTerms("Alan Knowles London", searchTerms("Alan Bermondsey"))).toBe(false);
  });

  it("still matches a single term anywhere in the fields", () => {
    expect(matchesAllTerms("Alan Knowles London", searchTerms("london"))).toBe(true);
  });

  it("matches everything when there is no query", () => {
    expect(matchesAllTerms("anything at all", [])).toBe(true);
  });
});

describe("nameHaystack", () => {
  it("is the name fields only — not the town, not the bio", () => {
    expect(nameHaystack({ first: "Alan", last: "Knowles", tradingName: "Bermondsey Therapy" })).toBe("Alan Knowles Bermondsey Therapy");
  });

  it("skips the fields a member hasn't filled in", () => {
    expect(nameHaystack({ first: "Alan", last: "Knowles", tradingName: "" })).toBe("Alan Knowles");
    expect(nameHaystack({ first: "Alan", last: null })).toBe("Alan");
  });

  it("reads the shown name, title and all, over the pair", () => {
    expect(nameHaystack({ name: "Dr Alan Knowles", first: "Alan", last: "Knowles", tradingName: "" })).toBe("Dr Alan Knowles");
  });
});

describe("matchesName", () => {
  const alan = { first: "Alan", last: "Knowles", tradingName: "" };

  // "Knowles" is also a hamlet. Geocoded, the search would become "10 members
  // within 178 miles" of a village, with the person actually called Knowles
  // nowhere in the results. This predicate is the gate that stops that, so it
  // has to be true for a surname on its own.
  it("is true for a surname on its own", () => {
    expect(matchesName(alan, "Knowles")).toBe(true);
  });

  it("is true for the full name, in either order", () => {
    expect(matchesName(alan, "Alan Knowles")).toBe(true);
    expect(matchesName(alan, "Knowles Alan")).toBe(true);
  });

  it("is FALSE for a town, so a place search still reaches the geocoder", () => {
    // Nobody is named Birmingham, so the gate opens and the query geocodes —
    // which is what finds the members in Solihull who never say "Birmingham".
    expect(matchesName({ first: "Alan", last: "Knowles", tradingName: "" }, "Birmingham")).toBe(false);
  });

  it("is FALSE for a word that only appears in the bio or the town", () => {
    // The gate reads NAMES only. A keyword search should still be free to
    // geocode if it happens to name a place.
    expect(matchesName(alan, "London")).toBe(false);
  });

  it("is false for an empty query", () => {
    expect(matchesName(alan, "")).toBe(false);
    expect(matchesName(alan, "   ")).toBe(false);
  });
});
