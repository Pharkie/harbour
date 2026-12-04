// Where a SYNTHETIC fixture member lives — the two derivations the dev seed uses
// to fill `country` and `postcode` from `src/db/fixtures/members.json`.
//
// 🛑 A SEPARATE FILE BECAUSE `seed.ts` CANNOT BE IMPORTED. It ends in
// `await main(); process.exit(0)`, so it connects and seeds on import — which is
// why `seed-staff-logins.test.ts` has to read it as TEXT. These two functions are
// pure and are the whole of the country/postcode rule, so putting them here lets
// `tests/unit/fixture-residence.test.ts` run the real derivation over all 700
// real fixture rows rather than a regex over a source file or a copy of the rule.

import { COUNTRIES, UK_CANONICAL, canonicalCountry } from "../lib/countries.js";
import { ukNationFromPostcode, type UkNation } from "../lib/placed-country.js";

/** The fixture fields these rules read. `Fixture` in seed.ts satisfies it. */
export type FixtureResidence = { location: string; postcode: string };

/**
 * COUNTRY OF RESIDENCE, DERIVED FROM THE TOWN — because the town is the only
 * thing in the fixture that says where a member actually is.
 *
 * 🛑 IT USED TO BE DERIVED FROM THE BILLING TIER, and the Country facet then
 * counted something untrue of every row it counted. The old rule was
 * `f.tier === "INTL" ? INTL_COUNTRIES[i % 10] : "United Kingdom"`, which never
 * looked at the town, so of the 87 fixture members with a non-UK town **83 were
 * filed under the wrong country** — twelve in Paris under "United Kingdom",
 * three in Dublin under Spain. It was wrong in both directions at once: the
 * facet offered Greece (26), Australia (28), Canada (18) and the United States
 * (17) — 89 members in four countries where not one fixture member has a town —
 * while **Sweden, where fourteen live, did not appear at all**. The four rows
 * that did agree agreed by coincidence of `i % 10`.
 *
 * The fixture's `location` is "<Town>, <Country>" with "UK" as its shorthand, so
 * the trailing token canonicalises straight through the picker's own alias table
 * ("UK" → "United Kingdom"). Non-UK towns span all three tiers, which is why the
 * tier was never a proxy for this: 12 of the 15 in Paris are on the UK tier, and
 * two of the Stockholm members are students.
 */
export function countryFor(f: FixtureResidence): string {
  const country = canonicalCountry(f.location.split(",").pop() ?? "");
  // A fixture town whose country the picker does not know would put a phantom
  // option in the Country facet — the exact class of wrongness this function was
  // rewritten to end — so refuse to seed it rather than publish it.
  if (!COUNTRIES.includes(country)) {
    throw new Error(`Fixture location "${f.location}" gives country "${country}", which is not in lib/countries.ts`);
  }
  return country;
}

/**
 * 🛑 `postcode` IS UK-ONLY — `schema/members.ts` says so, and it holds the
 * outward code (a district), not a foreign postal code.
 *
 * The fixture carries a real local postcode for every non-UK town ("20121",
 * "111 22", "75001"), and `outwardCode()` rightly refused 68 of the 87, so those
 * published no district at all. The other 19 were worse: Dublin's "D02" happens
 * to satisfy `OUTWARD_RE` (`D` + `0` + `2`), so nineteen Irish members were
 * publishing a UK postal district that does not exist.
 *
 * Null is the honest value, and it is a supported state rather than a gap: an
 * address needs a postcode OR a town (`isPlaceable`), the town is there, and the
 * coordinates are the fixture's real ones — so these members stay listed and
 * stay on the map, placed by town alone.
 *
 * That state is also the point. On prod, 33 of 174 listed members have no
 * postcode; before this change NO seeded member was in it (`postcode is null`
 * returned 0 of 700), so nothing in a listing, a facet count, an export or a
 * report ever exercised the branch `isPlaceable()` exists for.
 */
export function postcodeFor(f: FixtureResidence): string | null {
  return countryFor(f) === UK_CANONICAL ? f.postcode : null;
}

/**
 * The PLACED nation for a UK fixture member, from the postcode area — what the
 * postcode service would have said, had the seed asked it. The seed writes the
 * fixture's real coordinates straight into the row rather than geocoding 700
 * addresses on every rebuild, so the nation that a geocode would have recorded
 * beside them has to come from the same fixture: the area letters are the
 * honest source (`ukNationFromPostcode`, lib/placed-country.ts — the fallback
 * the live path never needs). Null outside the UK, where there is no nation.
 */
export function nationFor(f: FixtureResidence): UkNation | null {
  return countryFor(f) === UK_CANONICAL ? ukNationFromPostcode(f.postcode) : null;
}

/**
 * The PLACED region for a fixture member, by town: what the geocoder names for
 * that town (postcodes.io's English `region`, Nominatim's `state` elsewhere),
 * as `placed_region` would hold after a geocode. A table rather than a lookup
 * for the same reason as `nationFor`: the seed writes the fixture's coordinates
 * straight in rather than asking anybody. Null where the provider names none
 * (Scotland, Wales), and for a town the table does not know.
 */
const FIXTURE_REGIONS: Readonly<Record<string, string>> = {
  "London, UK": "London",
  "Bath, UK": "South West",
  "Bristol, UK": "South West",
  "Exeter, UK": "South West",
  "Birmingham, UK": "West Midlands",
  "Brighton, UK": "South East",
  "Oxford, UK": "South East",
  "Reading, UK": "South East",
  "Cambridge, UK": "East of England",
  "Norwich, UK": "East of England",
  "Leeds, UK": "Yorkshire and The Humber",
  "Sheffield, UK": "Yorkshire and The Humber",
  "York, UK": "Yorkshire and The Humber",
  "Manchester, UK": "North West",
  "Newcastle, UK": "North East",
  "Nottingham, UK": "East Midlands",
  "Amsterdam, Netherlands": "North Holland",
  "Berlin, Germany": "Berlin",
  "Dublin, Ireland": "Leinster",
  "Madrid, Spain": "Community of Madrid",
  "Milan, Italy": "Lombardy",
  "Paris, France": "Île-de-France",
  "Stockholm, Sweden": "Stockholm County",
};

export function regionFor(f: FixtureResidence): string | null {
  if (countryFor(f) === UK_CANONICAL && nationFor(f) !== "England") return null;
  return FIXTURE_REGIONS[f.location] ?? null;
}
