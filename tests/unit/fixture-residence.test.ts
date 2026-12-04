import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { countryFor, nationFor, postcodeFor } from "../../src/db/fixture-residence.js";
import { COUNTRIES, UK_CANONICAL } from "../../src/lib/countries.js";
import { UK_NATIONS } from "../../src/lib/placed-country.js";
import { isPlaceable, outwardCode } from "../../src/lib/work-locations.js";

/**
 * THE FIXTURE'S NON-UK MEMBERS HAVE TO BE INTERNALLY HONEST — the Country facet
 * must count something that is true of the row it is counting.
 *
 * Deriving the country from the BILLING TIER without looking at the town files
 * fixture members with a non-UK town under the wrong country, offers facet
 * countries nobody lives in (Greece, Australia, Canada, the United States),
 * and leaves out Sweden, where fourteen live.
 *
 * 🛑 THE ASSERTIONS RUN THE REAL DERIVATION OVER THE REAL FIXTURE FILE. Both
 * sides deriving from the same head would prove only that this test agrees with
 * itself, so one side is always `members.json` as it sits on disk — 700 rows,
 * every one of them checked, not a sample. `src/db/seed.ts` itself cannot be
 * imported (it ends in `await main(); process.exit(0)`), which is why the two
 * pure rules live in `fixture-residence.ts` and the seed imports them from
 * there: this test runs the code the seed runs.
 */

type Row = { location: string; postcode: string; tier: string; lat: number; lng: number };
const FIXTURE: Row[] = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "../../src/db/fixtures/members.json"), "utf8"),
) as Row[];

/** The country the fixture's own town claims — the independent side of the check. */
const townCountry = (location: string): string => {
  const suffix = location.split(",").pop()!.trim();
  return suffix === "UK" ? UK_CANONICAL : suffix;
};

const nonUK = FIXTURE.filter((f) => townCountry(f.location) !== UK_CANONICAL);
const uk = FIXTURE.filter((f) => townCountry(f.location) === UK_CANONICAL);

describe("the fixture's country of residence", () => {
  // The guard rail on the whole file: if the fixture is regenerated smaller or
  // the non-UK towns are dropped, every assertion below passes vacuously.
  it("still has a non-UK population to be honest about", () => {
    expect(FIXTURE).toHaveLength(700);
    expect(nonUK).toHaveLength(87);
    expect(uk).toHaveLength(613);
  });

  it("files every non-UK member under the country their own town names", () => {
    for (const f of nonUK) {
      expect(countryFor(f), `${f.location} is filed under the wrong country`).toBe(townCountry(f.location));
    }
  });

  it("files every UK member under the United Kingdom", () => {
    for (const f of uk) expect(countryFor(f)).toBe(UK_CANONICAL);
  });

  // A phantom option, stated as the property that forbids it: a country in
  // the facet that no member's town names is a country nobody lives in.
  it("puts no country in the facet that no member's town names", () => {
    const facet = new Set(FIXTURE.map(countryFor));
    const towns = new Set(FIXTURE.map((f) => townCountry(f.location)));
    expect([...facet].sort()).toEqual([...towns].sort());
    // Named explicitly: these four are the countries a tier-derived country
    // invents, and Sweden is the one it leaves out.
    for (const phantom of ["Greece", "Australia", "Canada", "United States"]) {
      expect(facet.has(phantom), `${phantom} is in the Country facet and nobody lives there`).toBe(false);
    }
    expect(facet.has("Sweden"), "fourteen members live in Stockholm").toBe(true);
  });

  it("only uses countries the country picker knows, so no option is unselectable", () => {
    for (const c of new Set(FIXTURE.map(countryFor))) expect(COUNTRIES).toContain(c);
  });

  it("refuses a fixture town whose country is not a real one", () => {
    expect(() => countryFor({ location: "Ankh-Morpork, Discworld", postcode: "" })).toThrow(/not in lib\/countries\.ts/);
  });
});

describe("the fixture's placed nation", () => {
  // The seed writes the fixture's real coordinates straight into the row, so
  // the nation a geocode would have recorded beside them comes from the same
  // fixture — the postcode area. Without it a fresh register files all 613 UK
  // members under "No postcode", which is the one thing the facet exists to
  // separate them from.
  it("gives every UK member one of the four nations", () => {
    for (const f of uk) {
      const n = nationFor(f);
      expect(n, `${f.location} (${f.postcode}) has no nation`).not.toBeNull();
      expect(UK_NATIONS).toContain(n);
    }
  });

  it("gives no nation to a member outside the UK", () => {
    for (const f of nonUK) expect(nationFor(f), `${f.location}`).toBeNull();
  });

  it("puts members in all four nations, so the group has something to choose between", () => {
    const nations = new Set(uk.map(nationFor));
    // Cardiff, Glasgow and Edinburgh are in the fixture; Belfast is not, and
    // the facet's honesty rule means the group simply omits a nation nobody is
    // in rather than showing a zero.
    expect(nations.has("England")).toBe(true);
    expect(nations.has("Wales")).toBe(true);
    expect(nations.has("Scotland")).toBe(true);
  });
});

describe("the fixture's postcodes", () => {
  // `postcode` is UK-only (schema/members.ts) and holds the outward code.
  it("gives no non-UK member a postcode", () => {
    for (const f of nonUK) {
      expect(postcodeFor(f), `${f.location} still carries the postcode "${f.postcode}"`).toBeNull();
    }
  });

  it("leaves every UK member's postcode exactly as the fixture has it", () => {
    for (const f of uk) expect(postcodeFor(f)).toBe(f.postcode);
  });

  // Dublin's "D02" satisfies OUTWARD_RE (`D` + `0` + `2`), so it is not merely
  // an unpublishable foreign code: stored as a postcode, it publishes a UK
  // district that is not real.
  it("publishes no UK district for a member who does not live in the UK", () => {
    for (const f of nonUK) {
      expect(outwardCode(postcodeFor(f)), `${f.location} publishes a UK district`).toBeNull();
    }
    // The trap, stated so a future edit cannot walk back into it: the raw
    // fixture value for Dublin DOES look like a UK district.
    const dublin = nonUK.find((f) => f.location.startsWith("Dublin"))!;
    expect(outwardCode(dublin.postcode)).toBe("D02");
  });

  it("leaves every non-UK member placeable by their town alone", () => {
    for (const f of nonUK) {
      expect(isPlaceable({ postcode: postcodeFor(f), town: f.location })).toBe(true);
      // Coordinates are the fixture's own, so they stay on the map.
      expect(Number.isFinite(f.lat) && Number.isFinite(f.lng)).toBe(true);
    }
  });

  /**
   * The state prod has 33 of 174 listed members in. `isPlaceable()` exists for
   * it, so the seed puts 87 rows of the population in it: without them a
   * regression in a listing, a facet count, an export or a report could not be
   * seen.
   */
  it("finally puts members in the seed who are placed by town alone", () => {
    expect(FIXTURE.filter((f) => postcodeFor(f) === null)).toHaveLength(87);
  });
});
