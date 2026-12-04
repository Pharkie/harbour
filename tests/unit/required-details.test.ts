import { describe, expect, it } from "vitest";

import { isUKCountry } from "../../src/lib/countries.js";
import {
  ALL_REQUIRED_DETAIL_FIELDS,
  ALWAYS_REQUIRED_DETAILS,
  hasRequiredDetails,
  missingDetailsMessage,
  missingRequiredDetails,
  postcodeRequiredFor,
  REQUIRED_DETAIL_LABELS,
  wouldBePlaceable,
  type RequiredDetailField,
} from "../../src/lib/required-details.js";
import { isPlaceable } from "../../src/lib/work-locations.js";

/**
 * What the Society cannot hold a member without.
 *
 * Every member needs a postal address, at least in part: the Society has to
 * know where its members are for them to be registered members.
 *
 * 🛑 THE TEST THAT MATTERS IS THE LAST ONE. This module is deliberately STRICTER
 * than `isPlaceable`, and a stricter rule sitting beside the canonical one is
 * exactly how a second address rule gets born. The implication — anything this
 * accepts is placeable — is asserted against the real `isPlaceable` rather than
 * against a copy of its logic, so if either side moves the two stop agreeing
 * here rather than in the directory.
 */

const complete = {
  name: "Margaret Okafor-Lindqvist",
  email: "margaret@example.org",
  address: "14 Hollin Row",
  town: "London",
  postcode: "KX4 7CK",
  country: "United Kingdom",
};

describe("missingRequiredDetails", () => {
  it("accepts a complete UK record", () => {
    expect(missingRequiredDetails(complete)).toEqual([]);
    expect(hasRequiredDetails(complete)).toBe(true);
  });

  it.each(ALWAYS_REQUIRED_DETAILS)("names %s when it is blank, wherever the member lives", (field) => {
    expect(missingRequiredDetails({ ...complete, [field]: "" })).toContain(field);
    expect(missingRequiredDetails({ ...complete, [field]: "   " })).toContain(field);
    expect(missingRequiredDetails({ ...complete, [field]: null })).toContain(field);
  });

  it("requires a postcode in the UK and nowhere else", () => {
    expect(missingRequiredDetails({ ...complete, postcode: "" })).toContain("postcode");
    // Athens: a town places her, and there is no UK-shaped postcode to give.
    const athens = { ...complete, town: "Athens", postcode: "", country: "Greece" };
    expect(missingRequiredDetails(athens)).toEqual([]);
    expect(hasRequiredDetails(athens)).toBe(true);
  });

  it("reads the UK by every name the country picker canonicalises", () => {
    // Both sides come from the real rule: whatever `isUKCountry` calls the UK is
    // what needs a postcode, so an alias added there cannot be missed here.
    for (const name of ["United Kingdom", "uk", "Britain", "Scotland", "GB"]) {
      expect(postcodeRequiredFor(name), name).toBe(isUKCountry(name));
    }
    expect(postcodeRequiredFor("Greece")).toBe(false);
    expect(postcodeRequiredFor("")).toBe(false);
  });

  it("lists the blanks in the order the form renders them", () => {
    const missing = missingRequiredDetails({ name: "", email: "", address: "", town: "", postcode: "", country: "" });
    // No postcode entry: nothing says they are in the UK, so nothing asks.
    expect(missing).toEqual(["name", "email", "address", "town", "country"]);
  });

  it("every field it can name has a label", () => {
    for (const f of ALL_REQUIRED_DETAIL_FIELDS) expect(REQUIRED_DETAIL_LABELS[f], f).toBeTruthy();
  });
});

describe("missingDetailsMessage", () => {
  it("reads as a sentence for one, two and three blanks", () => {
    expect(missingDetailsMessage(["town"])).toBe("We need your town or city.");
    expect(missingDetailsMessage(["town", "country"])).toBe("We need your town or city and country.");
    expect(missingDetailsMessage(["name", "town", "country"])).toBe("We need your name, town or city and country.");
  });

  it("is empty when nothing is missing, so a banner is never drawn over nothing", () => {
    expect(missingDetailsMessage([])).toBe("");
  });
});

describe("🛑 stricter than isPlaceable, never a rival to it", () => {
  const cases: { d: Record<string, string>; note: string }[] = [
    { d: complete, note: "a complete UK record" },
    { d: { ...complete, town: "Athens", postcode: "", country: "Greece" }, note: "an international record placed by its town" },
    { d: { ...complete, postcode: "N5" }, note: "an outward code, which is what the WordPress import gave us" },
  ];

  it.each(cases)("anything accepted is placeable — $note", ({ d }) => {
    expect(hasRequiredDetails(d)).toBe(true);
    // The implication, against the REAL rule rather than a restatement of it.
    expect(wouldBePlaceable(d)).toBe(true);
    expect(isPlaceable({ postcode: d.postcode, town: d.town })).toBe(true);
  });

  it("the converse does NOT hold, which is the whole point", () => {
    // `isPlaceable` is happy with a postcode alone. This module is not: the
    // Society needs somewhere to post to, not merely a point on a map.
    const postcodeOnly = { ...complete, address: "", town: "" };
    expect(isPlaceable({ postcode: postcodeOnly.postcode, town: postcodeOnly.town })).toBe(true);
    expect(hasRequiredDetails(postcodeOnly)).toBe(false);
    expect(missingRequiredDetails(postcodeOnly) as RequiredDetailField[]).toEqual(["address", "town"]);
  });
});
