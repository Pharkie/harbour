import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { UK_CANONICAL } from "../../src/lib/countries.js";
import { EMPTY_PEOPLE_FILTERS, matchesPeopleFilter, NOT_PLACED, type FilterablePerson } from "../../src/lib/people-filter.js";
import {
  crownDependencyOf,
  effectiveCountry,
  isUnplaced,
  NO_NATION,
  nationBucketOf,
  NOT_TRIED,
  NOTHING_TO_PLACE,
  PLACED_FAILURE_LABELS,
  PLACED_FAILURES,
  placeFromNominatimAddress,
  placeBreakdown,
  placeFromPostcodesIo,
  regionFromNominatimAddress,
  regionFromPostcodesIo,
  UK_NATIONS,
  ukNationFromPostcode,
  unplacedReason,
} from "../../src/lib/placed-country.js";

/**
 * THE PLACED-COUNTRY RULE: country is derived from where the
 * address places a member, with no override; the typed country stands in only
 * when nothing placed.
 *
 * One side of every provider assertion below is a REAL response body captured
 * from the live service (tests/fixtures/geocode/), so the parsers
 * meet the bytes the provider actually sends — `country_code` in lower case,
 * `state` carrying the nation, postcodes.io's `country` as a string on one
 * endpoint and an ARRAY on the other.
 */
const FIXTURES = new URL("../fixtures/geocode/", import.meta.url);
const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(name, FIXTURES), "utf8"));
const nominatimAddress = (name: string): unknown => (fixture(name) as { address: unknown }[])[0]!.address;

describe("the derive rule — placed beats typed", () => {
  it("takes the placed country when the address placed", () => {
    expect(effectiveCountry({ country: "United Kingdom", placedCountry: "Ireland" })).toBe("Ireland");
  });

  it("falls back to the typed country, canonicalised, when nothing placed", () => {
    expect(effectiveCountry({ country: "UK", placedCountry: null })).toBe(UK_CANONICAL);
    expect(effectiveCountry({ country: "Greece", placedCountry: "" })).toBe("Greece");
    expect(effectiveCountry({ country: "Greece", placedCountry: "   " })).toBe("Greece");
  });

  it("is null when neither is there", () => {
    expect(effectiveCountry({ country: null, placedCountry: null })).toBeNull();
    expect(effectiveCountry({ country: "  ", placedCountry: undefined })).toBeNull();
  });
});

describe("the nation bucket", () => {
  it("is one of the four when the provider named one", () => {
    for (const n of UK_NATIONS) expect(nationBucketOf(n)).toBe(n);
  });

  it("is 'No postcode' for anything else, including a county Nominatim calls a state", () => {
    expect(nationBucketOf(null)).toBe(NO_NATION);
    expect(nationBucketOf(undefined)).toBe(NO_NATION);
    expect(nationBucketOf("Attica")).toBe(NO_NATION);
  });
});

describe("nation from the postcode area — the seed's rule and the straddle tie-break", () => {
  it("knows the three nations that are not England", () => {
    expect(ukNationFromPostcode("EH1 1CK")).toBe("Scotland");
    expect(ukNationFromPostcode("G12")).toBe("Scotland");
    expect(ukNationFromPostcode("ZE1")).toBe("Scotland");
    expect(ukNationFromPostcode("CF10 2CK")).toBe("Wales");
    expect(ukNationFromPostcode("LL57")).toBe("Wales");
    expect(ukNationFromPostcode("bt60 1ck")).toBe("Northern Ireland");
  });

  it("files everything else in the UK shape as England", () => {
    expect(ukNationFromPostcode("SW1A 1AA")).toBe("England");
    expect(ukNationFromPostcode("N5")).toBe("England");
    expect(ukNationFromPostcode("BS8 1CK")).toBe("England");
  });

  it("splits the three border areas by district", () => {
    expect(ukNationFromPostcode("SY1"), "Shrewsbury").toBe("England");
    expect(ukNationFromPostcode("SY10"), "Oswestry — the district postcodes.io says straddles").toBe("England");
    expect(ukNationFromPostcode("SY16"), "Newtown").toBe("Wales");
    expect(ukNationFromPostcode("SY23"), "Aberystwyth").toBe("Wales");
    expect(ukNationFromPostcode("CH1"), "Chester").toBe("England");
    expect(ukNationFromPostcode("CH6"), "Flint").toBe("Wales");
    expect(ukNationFromPostcode("TD1"), "Galashiels").toBe("Scotland");
    expect(ukNationFromPostcode("TD15"), "Berwick-upon-Tweed").toBe("England");
  });

  it("gives no nation for the Crown Dependencies, BFPO, or something that is not a postcode", () => {
    expect(ukNationFromPostcode("JE2 3CK")).toBeNull();
    expect(ukNationFromPostcode("GY1")).toBeNull();
    expect(ukNationFromPostcode("IM1")).toBeNull();
    expect(ukNationFromPostcode("BF1 3CC")).toBeNull();
    expect(ukNationFromPostcode("")).toBeNull();
    expect(ukNationFromPostcode(null)).toBeNull();
    expect(ukNationFromPostcode("Carrickmara")).toBeNull();
  });
});

describe("postcodes.io — the nation is in `country`", () => {
  it("reads the string on a full-postcode response", () => {
    const body = fixture("postcodesio-sw1a1aa.json") as { result: { country: unknown } };
    expect(placeFromPostcodesIo(body.result.country, "SW1A 1AA")).toEqual({ country: UK_CANONICAL, nation: "England" });
  });

  it("reads the array on an outcode response", () => {
    const body = fixture("postcodesio-outcode-bt60.json") as { result: { country: unknown } };
    expect(body.result.country, "the outcode endpoint really does send an array").toEqual(["Northern Ireland"]);
    expect(placeFromPostcodesIo(body.result.country, "BT60")).toEqual({ country: UK_CANONICAL, nation: "Northern Ireland" });
  });

  it("settles a district that straddles a border by the side its area mostly sits on", () => {
    const body = fixture("postcodesio-outcode-sy10.json") as { result: { country: unknown } };
    expect(body.result.country).toEqual(["England", "Wales"]);
    expect(placeFromPostcodesIo(body.result.country, "SY10")).toEqual({ country: UK_CANONICAL, nation: "England" });
    // …and the other way when the area table says so. Made up, because no
    // captured body has Wales first; the rule is the same.
    expect(placeFromPostcodesIo(["Wales", "England"], "SY16")).toEqual({ country: UK_CANONICAL, nation: "Wales" });
    // A pair the area table cannot break stays with the provider's first.
    expect(placeFromPostcodesIo(["Scotland", "Wales"], "ZZ1")).toEqual({ country: UK_CANONICAL, nation: "Scotland" });
  });

  it("is still the UK when the field is missing or empty — a hit from this provider is a UK postcode", () => {
    expect(placeFromPostcodesIo(undefined, "N5")).toEqual({ country: UK_CANONICAL, nation: null });
    expect(placeFromPostcodesIo([], "N5")).toEqual({ country: UK_CANONICAL, nation: null });
  });
});

describe("Nominatim — the country is the code, the nation is the state", () => {
  it("places Edinburgh in Scotland, Cardiff in Wales, Belfast in Northern Ireland, London in England", () => {
    expect(placeFromNominatimAddress(nominatimAddress("nominatim-addr-edinburgh-uk.json"))).toEqual({ country: UK_CANONICAL, nation: "Scotland" });
    expect(placeFromNominatimAddress(nominatimAddress("nominatim-addr-cardiff.json"))).toEqual({ country: UK_CANONICAL, nation: "Wales" });
    expect(placeFromNominatimAddress(nominatimAddress("nominatim-addr-belfast-uk.json"))).toEqual({ country: UK_CANONICAL, nation: "Northern Ireland" });
    expect(placeFromNominatimAddress(nominatimAddress("nominatim-addr-london.json"))).toEqual({ country: UK_CANONICAL, nation: "England" });
  });

  it("places Athens in Greece with no nation — a Greek `state` is a region, not a UK nation", () => {
    const address = nominatimAddress("nominatim-addr-athens-greece.json") as { state: string };
    expect(address.state).toBe("Attica");
    expect(placeFromNominatimAddress(address)).toEqual({ country: "Greece", nation: null });
  });

  it("places Carrickmara, Co. Clare in Ireland, whatever the member typed", () => {
    // "Carrickmara co.clare" — typed country United Kingdom; the address
    // places it in County Clare.
    expect(placeFromNominatimAddress(nominatimAddress("nominatim-addr-carrickmara-co-clare.json"))).toEqual({ country: "Ireland", nation: null });
    // And a reverse lookup of the pin says the same (one object, same block).
    expect(placeFromNominatimAddress((fixture("nominatim-reverse-carrickmara.json") as { address: unknown }).address)).toEqual({ country: "Ireland", nation: null });
  });

  it("trusts the code over the name, so the answer is language-free", () => {
    expect(placeFromNominatimAddress({ country: "Ελλάς", country_code: "gr" })).toEqual({ country: "Greece", nation: null });
    // A name alone still resolves, through the same canonicaliser the typed
    // field uses.
    expect(placeFromNominatimAddress({ country: "Greece" })).toEqual({ country: "Greece", nation: null });
    expect(placeFromNominatimAddress({ country_code: "gb", state: "Greater London" })).toEqual({ country: UK_CANONICAL, nation: null });
    expect(placeFromNominatimAddress(undefined)).toEqual({ country: null, nation: null });
    expect(placeFromNominatimAddress("nonsense")).toEqual({ country: null, nation: null });
  });
});

describe("the People predicate's UK-nation dimension", () => {
  const person = (over: Partial<FilterablePerson>): FilterablePerson => ({
    first: "A",
    last: "B",
    email: "a@example.org",
    status: "Active",
    tier: "uk-member",
    renewal: "Auto",
    directoryOptIn: false,
    country: UK_CANONICAL,
    nation: null,
    filingState: "member",
    freeYearStage: null,
    ...over,
  });
  const scot = person({ nation: "Scotland" });
  const ukNoNation = person({ nation: null });
  const irish = person({ country: "Ireland", nation: null });

  it("narrows the UK members to the ticked nation, under the UK tick", () => {
    const f = { ...EMPTY_PEOPLE_FILTERS, countries: [UK_CANONICAL], nations: ["Scotland"] };
    expect(matchesPeopleFilter(scot, f)).toBe(true);
    expect(matchesPeopleFilter(ukNoNation, f)).toBe(false);
    expect(matchesPeopleFilter(irish, f), "not in the UK: out on the Country tick").toBe(false);
  });

  it("files a UK member with no nation under 'No postcode' — and never reaches outside the UK through it", () => {
    const f = { ...EMPTY_PEOPLE_FILTERS, countries: [UK_CANONICAL], nations: [NO_NATION] };
    expect(matchesPeopleFilter(ukNoNation, f)).toBe(true);
    expect(matchesPeopleFilter(scot, f)).toBe(false);
    expect(matchesPeopleFilter(irish, f)).toBe(false);
  });

  it("leaves a member outside the UK to the Country tick — Ireland beside Wales adds the Irish, not nobody", () => {
    const f = { ...EMPTY_PEOPLE_FILTERS, countries: [UK_CANONICAL, "Ireland"], nations: ["Wales"] };
    expect(matchesPeopleFilter(irish, f)).toBe(true);
    expect(matchesPeopleFilter(scot, f)).toBe(false);
    expect(matchesPeopleFilter(person({ nation: "Wales" }), f)).toBe(true);
    // And with no Country tick at all (a stored view), a nation still narrows
    // only the UK: the Country group's other counts stay honest.
    const bare = { ...EMPTY_PEOPLE_FILTERS, nations: ["Wales"] };
    expect(matchesPeopleFilter(irish, bare)).toBe(true);
    expect(matchesPeopleFilter(scot, bare)).toBe(false);
  });

  it("is a no-op when nothing is ticked", () => {
    for (const p of [scot, ukNoNation, irish]) expect(matchesPeopleFilter(p, EMPTY_PEOPLE_FILTERS)).toBe(true);
  });
});

// ── The addresses that could not be placed ───────────────────────────────────

describe("the Crown Dependencies — a postcode class, not an unknown postcode", () => {
  it("names Jersey, Guernsey and the Isle of Man from the area letters", () => {
    // The four Channel Islands members the backfill filed as "not one the
    // postcode service knows", as typed on the beta: with and without a space.
    expect(crownDependencyOf("JE2 3CM")).toBe("Jersey");
    expect(crownDependencyOf("JE31CO")).toBe("Jersey");
    expect(crownDependencyOf("GY12CV")).toBe("Guernsey");
    expect(crownDependencyOf("gy7 9xk")).toBe("Guernsey");
    expect(crownDependencyOf("IM1 1CC")).toBe("Isle of Man");
  });

  it("is null for every UK area, including the one-letter areas a two-letter rule could swallow", () => {
    expect(crownDependencyOf("G12 8CQ"), "Glasgow, not Guernsey").toBeNull();
    expect(crownDependencyOf("SW1A 1AA")).toBeNull();
    expect(crownDependencyOf("IV2 3CC"), "Inverness").toBeNull();
    expect(crownDependencyOf("BT60 1CK")).toBeNull();
    expect(crownDependencyOf("MI6 9RE"), "nonsense is still not a dependency").toBeNull();
    expect(crownDependencyOf(null)).toBeNull();
    expect(crownDependencyOf("")).toBeNull();
  });

  it("reads Jersey off Nominatim's own answer for St Helier", () => {
    // country_code "je". The placed country is Jersey,
    // not the UK, and there is no nation: it is not in one.
    expect(placeFromNominatimAddress(nominatimAddress("nominatim-addr-st-helier-jersey.json"))).toEqual({ country: "Jersey", nation: null });
  });
});

describe("why an address is not on the map — the reason vocabulary", () => {
  it("has three recorded failures, each with the office's words for it", () => {
    expect([...PLACED_FAILURES]).toEqual(["postcode_unknown", "town_not_found", "unavailable"]);
    expect(PLACED_FAILURE_LABELS).toEqual({
      postcode_unknown: "Postcode not known to the postcode service",
      town_not_found: "Town not found",
      unavailable: "The service did not answer",
    });
  });

  it("prints the recorded failure for a placeable address", () => {
    expect(unplacedReason({ postcode: "MI6 9RE", town: null, placedFailure: "postcode_unknown", placedAttemptedAt: new Date() })).toBe("Postcode not known to the postcode service");
    expect(unplacedReason({ postcode: null, town: "Est Harlow, Nova Scotia", placedFailure: "town_not_found", placedAttemptedAt: new Date() })).toBe("Town not found");
    expect(unplacedReason({ postcode: null, town: "Aversa", placedFailure: "unavailable", placedAttemptedAt: new Date() })).toBe("The service did not answer");
  });

  it("says 'Nothing to place' for a record with neither postcode nor town, whatever else is recorded", () => {
    expect(unplacedReason({ postcode: null, town: null, placedFailure: null, placedAttemptedAt: null })).toBe(NOTHING_TO_PLACE);
    expect(unplacedReason({ postcode: "  ", town: "", placedFailure: "town_not_found", placedAttemptedAt: new Date() })).toBe(NOTHING_TO_PLACE);
  });

  it("tells a row nothing has looked up from one a provider failed to answer", () => {
    expect(unplacedReason({ postcode: "SW1A 1AA", town: null, placedFailure: null, placedAttemptedAt: null })).toBe(NOT_TRIED);
    // Attempted, no failure code, not placed: only a provider that did not
    // answer leaves that shape (a row from before the reason was recorded).
    expect(unplacedReason({ postcode: "SW1A 1AA", town: null, placedFailure: null, placedAttemptedAt: new Date() })).toBe("The service did not answer");
    // A value outside the vocabulary is not trusted as a reason.
    expect(unplacedReason({ postcode: "SW1A 1AA", town: null, placedFailure: "gremlins", placedAttemptedAt: null })).toBe(NOT_TRIED);
  });

  it("'unplaced' means a placeable address with no coordinates — nothing to place is not unplaced", () => {
    expect(isUnplaced({ postcode: "MI6 9RE", town: null, latitude: null })).toBe(true);
    expect(isUnplaced({ postcode: null, town: "Est Harlow", latitude: null })).toBe(true);
    expect(isUnplaced({ postcode: "SW1A 1AA", town: null, latitude: 51.5 })).toBe(false);
    expect(isUnplaced({ postcode: null, town: null, latitude: null })).toBe(false);
  });
});

describe("the People predicate's 'Not placed' option", () => {
  const person = (over: Partial<FilterablePerson>): FilterablePerson => ({
    first: "A",
    last: "B",
    email: "a@example.org",
    status: "Active",
    tier: "uk-member",
    renewal: "Auto",
    directoryOptIn: false,
    country: UK_CANONICAL,
    nation: null,
    filingState: "member",
    freeYearStage: null,
    ...over,
  });
  const unplacedUk = person({ unplaced: true });
  const placedUk = person({ unplaced: false, nation: "England" });
  const unplacedIrish = person({ country: "Ireland", unplaced: true });

  it("ticks the members whose address is not on the map, whatever country they typed", () => {
    const f = { ...EMPTY_PEOPLE_FILTERS, countries: [NOT_PLACED] };
    expect(matchesPeopleFilter(unplacedUk, f)).toBe(true);
    expect(matchesPeopleFilter(unplacedIrish, f)).toBe(true);
    expect(matchesPeopleFilter(placedUk, f)).toBe(false);
  });

  it("is an OR beside a country, like any two ticks in one group", () => {
    const f = { ...EMPTY_PEOPLE_FILTERS, countries: [NOT_PLACED, "Ireland"] };
    expect(matchesPeopleFilter(unplacedUk, f)).toBe(true);
    expect(matchesPeopleFilter(unplacedIrish, f)).toBe(true);
    expect(matchesPeopleFilter(person({ country: "Ireland", unplaced: false }), f)).toBe(true);
    expect(matchesPeopleFilter(placedUk, f)).toBe(false);
  });

  it("fails closed for a payload that has not carried the flag", () => {
    // A stored view or an audience resolver that never learned the field
    // must match nobody on this tick, never everybody.
    expect(matchesPeopleFilter(person({}), { ...EMPTY_PEOPLE_FILTERS, countries: [NOT_PLACED] })).toBe(false);
  });
});

describe("the region below the country", () => {
  const nominatim = (name: string) => {
    const address = nominatimAddress(name);
    return regionFromNominatimAddress(address, placeFromNominatimAddress(address));
  };

  it("reads Nominatim's state outside the UK, and its state_district where there is no state", () => {
    expect(nominatim("nominatim-addr-athens-greece.json")).toBe("Attica");
    expect(nominatim("nominatim-addr-aversa-italy.json")).toBe("Campania");
    expect(nominatim("nominatim-addr-carrickmara-co-clare.json")).toBe("Munster");
    // The shape of a live answer for "Austin, Texas" (2026-10-28).
    const austin = { city: "Austin", county: "Travis County", state: "Texas", country: "United States", country_code: "us" };
    expect(regionFromNominatimAddress(austin, placeFromNominatimAddress(austin))).toBe("Texas");
  });

  it("in the UK, reads England's state_district and never the nation", () => {
    expect(nominatim("nominatim-addr-london.json"), "no state_district in the London answer").toBeNull();
    expect(nominatim("nominatim-addr-edinburgh-uk.json")).toBeNull();
    const birmingham = { city: "Birmingham", state_district: "West Midlands", state: "England", country_code: "gb" };
    expect(regionFromNominatimAddress(birmingham, placeFromNominatimAddress(birmingham))).toBe("West Midlands");
    const glasgow = { city: "Glasgow", state_district: "Somewhere", state: "Scotland", country_code: "gb" };
    expect(regionFromNominatimAddress(glasgow, placeFromNominatimAddress(glasgow))).toBeNull();
    expect(nominatim("nominatim-addr-st-helier-jersey.json")).toBeNull();
  });

  it("reads postcodes.io's region for England only", () => {
    const body = fixture("postcodesio-sw1a1aa.json") as { result: { country: unknown; region: unknown } };
    expect(regionFromPostcodesIo(body.result.region, placeFromPostcodesIo(body.result.country, "SW1A 1AA"))).toBe("London");
    expect(regionFromPostcodesIo("Scotland", { country: UK_CANONICAL, nation: "Scotland" })).toBeNull();
    expect(regionFromPostcodesIo(null, { country: UK_CANONICAL, nation: "England" })).toBeNull();
  });
});

describe("placeBreakdown — the rows under a country", () => {
  const t = (country: string, nation: string | null, region: string | null, value: number) => ({ country, nation, region, value });
  const tallies = [
    t(UK_CANONICAL, "England", "London", 5),
    t(UK_CANONICAL, "England", "South East", 2),
    t(UK_CANONICAL, "England", null, 1),
    t(UK_CANONICAL, "Scotland", null, 3),
    t(UK_CANONICAL, null, null, 1),
    t("United States", null, "Texas", 2),
    t("United States", null, null, 1),
    t("France", null, null, 4),
  ];
  const rows = (country: string) => placeBreakdown(country, tallies, (a, b) => a + b, (n) => n).map((r) => [r.label, r.value, r.nation ?? null]);

  it("puts England's regions under England, then the other nations", () => {
    expect(rows(UK_CANONICAL)).toEqual([
      ["England", 8, "England"],
      ["England · London", 5, null],
      ["England · South East", 2, null],
      ["England · region not known", 1, null],
      ["Scotland", 3, "Scotland"],
      [NO_NATION, 1, NO_NATION],
    ]);
  });

  it("breaks another country down by region only when it has one", () => {
    expect(rows("United States")).toEqual([
      ["Texas", 2, null],
      ["Region not known", 1, null],
    ]);
    expect(rows("France")).toEqual([]);
  });
});
