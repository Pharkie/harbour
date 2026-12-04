import { describe, expect, it } from "vitest";

import fixtures from "./fixtures/postcodes-io.json";
import {
  autocompleteUrl,
  isAutocompleteCandidate,
  isCompletePostcode,
  lookupUrl,
  parseAutocomplete,
  parseLookup,
  shouldSuggest,
  townFromArea,
  type PostcodeArea,
} from "../../src/lib/postcode-lookup.js";

// Every payload here is a CAPTURED response from the live api.postcodes.io
// (tests/unit/fixtures/postcodes-io.json) — not a shape
// written from the same assumption as the parser. The town derivation is the
// part worth pinning: postcodes.io has no post-town field, so "town" is a
// judgement about which of four place-name fields to trust, and the rural cases
// are where a plausible-looking choice goes wrong.

const lookup = fixtures.lookup as Record<string, { result: PostcodeArea } | undefined>;

/** The captured response body for a postcode, or a loud failure if it's not in the fixture. */
function body(postcode: string): { result: PostcodeArea } {
  const entry = lookup[postcode];
  if (!entry) throw new Error(`No captured fixture for ${postcode} — recapture tests/unit/fixtures/postcodes-io.json`);
  return entry;
}
const area = (postcode: string): PostcodeArea => body(postcode).result;

describe("townFromArea", () => {
  it("takes the built-up area when there is one", () => {
    expect(townFromArea(area("N51UP"))).toBe("Islington");
    expect(townFromArea(area("CB236DP"))).toBe("Cambourne");
  });

  it("strips the council's “City of” prefix", () => {
    // bua is "City of Westminster"; nobody writes that in an address field.
    expect(area("SW1A1AA").bua).toBe("City of Westminster");
    expect(townFromArea(area("SW1A1AA"))).toBe("Westminster");
  });

  it("falls back to the parish where there is no built-up area", () => {
    // Rural Northumberland: bua is null, and admin_district is the COUNTY.
    expect(area("NE470AA").bua).toBeNull();
    expect(area("NE470AA").admin_district).toBe("Northumberland");
    expect(townFromArea(area("NE470AA"))).toBe("Slaley");
  });

  it("falls back to the travel-to-work area when there is no parish either", () => {
    expect(area("EH12NG").bua).toBeNull();
    expect(area("EH12NG").parish).toBeNull();
    expect(townFromArea(area("EH12NG"))).toBe("Edinburgh");
  });

  it("never offers “unparished area” as a town", () => {
    expect(townFromArea({ parish: "Islington, unparished area", ttwa: "London" })).toBe("London");
  });

  it("never offers a district that is only a local authority when nothing better exists", () => {
    // The last resort still fires — a wrong-ish town beats an empty field the
    // member has to fill by hand — but it is genuinely last.
    expect(townFromArea({ admin_district: "South Cambridgeshire" })).toBe("South Cambridgeshire");
    expect(townFromArea({ bua: "Cambourne", admin_district: "South Cambridgeshire" })).toBe("Cambourne");
  });

  it("returns null when the result carries no place name at all", () => {
    expect(townFromArea({})).toBeNull();
    expect(townFromArea({ bua: "  ", parish: null })).toBeNull();
  });
});

describe("parseLookup", () => {
  it("reads postcode, town and centroid off a real result", () => {
    expect(parseLookup(body("SW1A1AA"))).toEqual({
      postcode: "SW1A 1AA", // canonical spacing, which is why we re-read it
      town: "Westminster",
      latitude: 51.50101,
      longitude: -0.141563,
    });
  });

  it("returns null for a body with no result", () => {
    expect(parseLookup({ status: 404, error: "Postcode not found" })).toBeNull();
    expect(parseLookup(null)).toBeNull();
  });
});

describe("parseAutocomplete", () => {
  it("reads the suggestion list off a real response", () => {
    const suggestions = parseAutocomplete(fixtures.autocomplete.n5);
    expect(suggestions).toHaveLength(3); // captured with limit=3, so the cap is honoured
    for (const s of suggestions) expect(s).toMatch(/^N5 /);
  });

  it("returns [] for the no-match response, which is a 200 with a null result", () => {
    // Not a 404 — the parser has to handle a successful response that found nothing.
    expect(fixtures.autocomplete.zz99zz.result).toBeNull();
    expect(parseAutocomplete(fixtures.autocomplete.zz99zz)).toEqual([]);
  });
});

describe("url building", () => {
  it("strips the internal space, which the path segment can't carry", () => {
    expect(lookupUrl(" n5 1ck ")).toBe("https://api.postcodes.io/postcodes/n51ck");
    expect(autocompleteUrl("n5 1", 5)).toBe("https://api.postcodes.io/postcodes/n51/autocomplete?limit=5");
  });

  it("encodes anything a person can type into the field", () => {
    expect(autocompleteUrl("n5/../admin")).toContain("n5%2F..%2Fadmin");
  });
});

describe("shouldSuggest", () => {
  it("offers suggestions while the postcode is still incomplete", () => {
    expect(shouldSuggest("n5")).toBe(true);
    expect(shouldSuggest("N5 1")).toBe(true);
    expect(shouldSuggest("SW1A 1")).toBe(true);
  });

  it("stops once the postcode is complete, so nothing hangs over the Save button", () => {
    expect(shouldSuggest("N5 1CK")).toBe(false);
    expect(shouldSuggest("n51ck")).toBe(false); // unspaced is still complete
    expect(shouldSuggest("SW1A 1AA")).toBe(false);
  });

  it("stays quiet below the two-character floor", () => {
    expect(shouldSuggest("")).toBe(false);
    expect(shouldSuggest("n")).toBe(false);
  });
});

describe("isAutocompleteCandidate", () => {
  it("waits for two characters before asking", () => {
    expect(isAutocompleteCandidate("")).toBe(false);
    expect(isAutocompleteCandidate("n")).toBe(false);
    expect(isAutocompleteCandidate("n5")).toBe(true);
    expect(isAutocompleteCandidate(" n 5 ")).toBe(true); // spaces don't count
  });
});

describe("isCompletePostcode", () => {
  // The distinction the whole flow turns on: a fragment gets suggestions, a whole
  // postcode gets its town looked up. Before this existed, someone who typed their
  // postcode out in full — which is what most people do — got neither, and the
  // feature looked like it wasn't there.
  it("is true for a whole postcode, spaced or not", () => {
    expect(isCompletePostcode("N5 1CK")).toBe(true);
    expect(isCompletePostcode("n51ck")).toBe(true);
    expect(isCompletePostcode(" SW1A 1AA ")).toBe(true);
  });

  it("is false for a fragment", () => {
    expect(isCompletePostcode("N5")).toBe(false);
    expect(isCompletePostcode("N5 1")).toBe(false);
    expect(isCompletePostcode("")).toBe(false);
  });

  it("is the exact complement of shouldSuggest above the two-character floor", () => {
    for (const v of ["N5", "N5 1", "SW1A 1", "N5 1CK", "sw1a1aa"]) {
      expect(shouldSuggest(v)).toBe(!isCompletePostcode(v));
    }
  });
});
