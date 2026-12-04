import { describe, expect, it } from "vitest";

import { EMPTY_PEOPLE_FILTERS, inPlace, matchesPeopleFilter, normalisePlace, peopleSearchText, type FilterablePerson } from "../../src/lib/people-filter.js";
import { listFieldVisible, rowFor, seesMap, type MemberRecord } from "../../src/lib/people-list.js";
import { nearestFirst, offersPlace, placeArea, placeLookupWanted, postcodeLabel } from "../../src/lib/people-map-place.js";

// People search reads where somebody is (design G, 3 Nov), for a role that may
// read contact details; the People map turns a place nobody matches into an
// area, nearest first (design H).
const person = (over: Partial<FilterablePerson>): FilterablePerson => ({
  name: "Jane Smith",
  first: "Jane",
  last: "Smith",
  email: "jane@example.org",
  status: "Active",
  tier: null,
  renewal: "Auto",
  directoryOptIn: false,
  country: null,
  nation: null,
  filingState: "member",
  freeYearStage: null,
  ...over,
});
const q = (text: string) => ({ ...EMPTY_PEOPLE_FILTERS, q: text });

describe("the People search box", () => {
  const byTown = person({ searchText: peopleSearchText({ town: "Cambridge", postcode: "CB1 2CK" }) });
  const byPostcode = person({ searchText: peopleSearchText({ town: "London", postcode: "n52cv" }) });
  const byPractice = person({ searchText: peopleSearchText({ town: "Ely", places: [{ label: "Mill Road rooms", town: "Cambridge", postcode: "CB1 3MO" }] }) });
  const elsewhere = person({ searchText: peopleSearchText({ town: "Enfield", postcode: "EN5 1CI", phone: "020 7946 0000" }) });

  it("finds 'Cambridge' by home town and by a practice's town", () => {
    expect(matchesPeopleFilter(byTown, q("Cambridge"))).toBe(true);
    expect(matchesPeopleFilter(byPractice, q("cambridge"))).toBe(true);
    expect(matchesPeopleFilter(elsewhere, q("Cambridge"))).toBe(false);
  });

  it("finds 'N5 2CV' typed with or without its space, and 'N5' as the district", () => {
    for (const text of ["N5 2CV", "n52cv", "N5"]) expect(matchesPeopleFilter(byPostcode, q(text)), text).toBe(true);
    // A district matches at the start of the postcode, never inside EN5.
    expect(matchesPeopleFilter(elsewhere, q("N5"))).toBe(false);
  });

  it("finds a practice by its name and postcode, and a phone typed either way", () => {
    expect(matchesPeopleFilter(byPractice, q("Mill Road"))).toBe(true);
    expect(matchesPeopleFilter(byPractice, q("CB1 3MO"))).toBe(true);
    expect(matchesPeopleFilter(elsewhere, q("020 7946"))).toBe(true);
    expect(matchesPeopleFilter(elsewhere, q("02079460000"))).toBe(true);
  });

  it("still finds by name and email", () => {
    expect(matchesPeopleFilter(byTown, q("smith"))).toBe(true);
    expect(matchesPeopleFilter(byTown, q("jane@"))).toBe(true);
  });

  it("a role that may not read contact details gets no place text, so its search reads name and email only", () => {
    // The Emails admin lists people but reads no addresses (and gets no map).
    expect(listFieldVisible("emails_admin", "searchText")).toBe(false);
    expect(seesMap("emails_admin")).toBe(false);
    expect(listFieldVisible("registration_admin", "searchText")).toBe(true);
    const record = { ...byTown, id: "p1", email: "jane@example.org", searchText: byTown.searchText! } as unknown as MemberRecord;
    const cut = rowFor("emails_admin", record) as unknown as FilterablePerson;
    expect(cut.searchText).toBeUndefined();
    expect(matchesPeopleFilter({ ...byTown, searchText: cut.searchText }, q("Cambridge"))).toBe(false);
    expect(matchesPeopleFilter({ ...byTown, searchText: cut.searchText }, q("Smith"))).toBe(true);
  });
});

describe("the search box's words", () => {
  it("reads commas and runs of space alike on both sides: 'Cambridge, UK' and 'cambridge uk'", () => {
    const p = person({ searchText: peopleSearchText({ town: "Cambridge, UK" }) });
    for (const text of ["Cambridge, UK", "cambridge uk", "Cambridge,UK", "cambridge   uk", "Cambridge"]) expect(matchesPeopleFilter(p, q(text)), text).toBe(true);
  });

  it("a district typed alone is that district: 'N1' is not N16, 'E1' is not E10, 'SW1' is not SW19", () => {
    const at = (postcode: string) => person({ searchText: peopleSearchText({ postcode }) });
    expect(matchesPeopleFilter(at("N1 2CK"), q("N1"))).toBe(true);
    expect(matchesPeopleFilter(at("N1"), q("N1"))).toBe(true);
    expect(matchesPeopleFilter(at("N16 7CK"), q("N1"))).toBe(false);
    expect(matchesPeopleFilter(at("E10 5CC"), q("E1"))).toBe(false);
    expect(matchesPeopleFilter(at("SW19 1CC"), q("SW1"))).toBe(false);
    // Typing on past the district still narrows by prefix.
    expect(matchesPeopleFilter(at("N16 7CK"), q("N16 7"))).toBe(true);
  });
});

describe("a place is a filter", () => {
  // N5 2CV, and people 0.5, 1.5, 3 and 40 miles north of it.
  const at = { lat: 51.5536, lng: -0.0985 };
  const north = (miles: number) => ({ lat: at.lat + miles / 69.05, lng: at.lng });
  const everyone = [
    { id: "far", ...north(40) },
    { id: "c", ...north(3) },
    { id: "a", ...north(0.5) },
    { id: "b", ...north(1.5) },
  ];

  it("names a postcode as it is written", () => {
    expect(postcodeLabel("n52cv")).toBe("N5 2CV");
    expect(postcodeLabel(" n5 ")).toBe("N5");
  });

  it("a point reaches out to the 10th-nearest of everyone, rounded up to a plain step", () => {
    const place = placeArea("N5 2CV", { label: "N5 2CV", ...at, box: null }, everyone);
    // Four people on the map, so the 4th (40 miles) sets the circle: 50 miles.
    expect(place.radiusMiles).toBe(50);
    expect(nearestFirst(place, everyone.filter((p) => inPlace(p, place))).map((p) => [p.id, p.distanceMiles])).toEqual([
      ["a", 0.5],
      ["b", 1.5],
      ["c", 3],
      ["far", 40],
    ]);
  });

  it("a boundary holding 10 or more is everyone inside it, and no circle", () => {
    const box = { south: at.lat - 0.03, north: at.lat + 0.03, west: at.lng - 0.1, east: at.lng + 0.1 };
    const crowd = Array.from({ length: 12 }, (_, i) => ({ lat: at.lat + (i - 6) * 0.004, lng: at.lng }));
    const place = placeArea("Islington", { label: "Islington", ...at, box }, [...crowd, ...everyone]);
    expect(place.radiusMiles).toBeNull();
    expect(everyone.filter((p) => inPlace(p, place)).map((p) => p.id)).toEqual(["a", "b"]);
  });

  it("a town whose boundary holds fewer than 10 ('Ely') reaches the members around it, out to the 10th-nearest", () => {
    // Ely's own box holds nobody; 23 people 15 miles south, in Cambridge.
    const ely = { lat: 52.3995, lng: 0.2624 };
    const box = { south: ely.lat - 0.02, north: ely.lat + 0.02, west: ely.lng - 0.03, east: ely.lng + 0.03 };
    const cambridge = Array.from({ length: 23 }, (_, i) => ({ id: `cam${i}`, lat: ely.lat - 15 / 69.05 + i * 0.001, lng: ely.lng }));
    const place = placeArea("Ely", { label: "Ely", ...ely, box }, cambridge);
    expect(place.radiusMiles).toBe(25);
    expect(cambridge.filter((p) => inPlace(p, place)).length).toBe(23);
  });

  it("the list, the map and the audience test one area: the same people whatever asks", () => {
    const place = placeArea("N5 2CV", { label: "N5 2CV", ...at, box: null }, everyone.slice(1));
    const rows = everyone.map((p) => person({ name: p.id, point: { lat: p.lat, lng: p.lng } }));
    const filter = { ...EMPTY_PEOPLE_FILTERS, q: "N5 2CV", place };
    // The list and the audience run the shared predicate; the map draws the
    // pins of the people it passes. The place answers the search, so the
    // text matching nobody's details does not empty it.
    const listed = rows.filter((r) => matchesPeopleFilter(r, filter)).map((r) => r.name);
    const asAudience = rows.filter((r) => matchesPeopleFilter(r, filter, false, undefined, false)).map((r) => r.name);
    const mapped = everyone.filter((p) => listed.includes(p.id) && inPlace(p, place)).map((p) => p.id);
    expect(listed).toEqual(["c", "a", "b"]);
    expect(asAudience).toEqual(listed);
    expect(mapped).toEqual(listed);
    // A person with no point is in no place.
    expect(matchesPeopleFilter(person({ point: null }), filter)).toBe(false);
  });

  it("a stored place that is malformed matches nobody, never everybody", () => {
    const bad = normalisePlace({ q: "x", lat: "51", lng: 0, radiusMiles: 5 })!;
    expect(matchesPeopleFilter(person({ point: at }), { ...EMPTY_PEOPLE_FILTERS, place: bad })).toBe(false);
  });
});

describe("when the search turns to a place", () => {
  const base = { readsAddresses: true, q: "Cambridge", placeSet: false, viewOpen: false };

  it("an open saved view answers for itself: no lookup, so it never turns into a place", () => {
    // The Emails admin's shared "Cambridge" (name and email only) opened by
    // the Membership secretary shows its own 0, as its rail count and audience do.
    expect(placeLookupWanted({ ...base, viewOpen: true })).toBe(false);
    // Edit the text and it is the reader's own search again.
    expect(placeLookupWanted(base)).toBe(true);
  });

  it("no lookup for a role that reads no addresses, a place already set, or one letter", () => {
    expect(placeLookupWanted({ ...base, readsAddresses: false })).toBe(false);
    expect(placeLookupWanted({ ...base, placeSet: true })).toBe(false);
    expect(placeLookupWanted({ ...base, q: "C" })).toBe(false);
  });

  it("offers the place only for its whole name or a postcode, never a word inside a name", () => {
    expect(offersPlace("Kendal", "Kendal")).toBe(true);
    expect(offersPlace("cambridge, uk", "Cambridge UK")).toBe(true);
    expect(offersPlace("N5 2CV", "N5 2CV")).toBe(true);
    expect(offersPlace("n1", "N1")).toBe(true);
    expect(offersPlace("Abbott", "Stoke Abbott")).toBe(false);
    expect(offersPlace("Barnet", "Chipping Barnet")).toBe(false);
    expect(offersPlace("Hand", "Cross in Hand")).toBe(false);
  });
});
