import { describe, expect, it } from "vitest";
import { reg } from "./_registers";

import { directoryCountLine, formatPostcode } from "../../src/lib/directory-search.js";
import { facetDirectory, parsePlaceResult, type DirectoryEntry, type DirectoryFilters } from "../../src/services/directory.js";

// The directory's place search, the cases docs/find-a-therapist-spec.md left
// as they were: the 150-mile cap, a map area, the count line's unchanged forms.
// The spec's own rules (the reach, "inside", every line form) are
// tests/unit/find-a-therapist-rules.test.ts.

const EPOCH = new Date("2026-01-01T00:00:00Z");
const m = (id: string, lat: number, lng: number, over: Partial<DirectoryEntry> = {}): DirectoryEntry => ({
  id,
  slug: id,
  name: `Person ${id}`,
  first: "Person",
  last: id,
  registeredWith: reg("UKCP"), memberOf: [],
  town: "Somewhere, UK",
  country: "United Kingdom",
  settings: [],
  clientTypes: [],
  workTypes: [],
  tradingName: "",
  website: "",
  languages: "",
  bio: "",
  feePerSession: "",
  concessionaryRate: "",
  concessions: [],
  areasOfExperience: [],
  alsoTrainedIn: [],
  specialistTrainings: [],
  access: [],
  lat,
  lng,
  hasPhoto: false,
  updatedAt: EPOCH,
  ...over,
});

/** A place with a boundary, drawn as its rectangle. */
const placeIn = (centre: { lat: number; lng: number }, b: { south: number; north: number; west: number; east: number }): DirectoryFilters => ({
  place: {
    centre,
    shape: { type: "Polygon", coordinates: [[[b.west, b.south], [b.east, b.south], [b.east, b.north], [b.west, b.north], [b.west, b.south]]] },
    boundary: "settlement",
  },
});
const ids = (r: { entries: DirectoryEntry[] }) => r.entries.map((e) => e.id);
const line = (r: ReturnType<typeof facetDirectory>, kind: "place" | "point", label: string) =>
  directoryCountLine({
    kind,
    total: r.total,
    label,
    boundary: "settlement",
    inside: r.place?.inside,
    reachMiles: r.place?.reachMiles,
    nearestMiles: r.place?.nearestMiles,
    capped: r.place?.capped,
    beyondCap: r.place?.beyondCap,
    capMiles: 150,
    nearestPlaces: [...new Set(r.entries.map((e) => e.town.split(",")[0]!.trim()))],
  });

describe("a place overseas, with the 150-mile cap", () => {
  const LISBON = { lat: 38.7223, lng: -9.1393 };
  const LISBON_BOX = { south: 38.6913, north: 38.7967, west: -9.2298, east: -9.0863 };
  const MADRID = Array.from({ length: 5 }, (_, i) => m(`mad${i}`, 40.4168 + i * 0.001, -3.7038, { town: "Madrid, Spain", country: "Spain" }));

  it("within the cap: the nearest are listed as for any place", () => {
    const pop = [m("cascais", 38.6979, -9.4215, { town: "Cascais, Portugal", country: "Portugal" }), ...MADRID];
    const r = facetDirectory(pop, placeIn(LISBON, LISBON_BOX));
    // Cascais is 15 miles off; Madrid, 313, is past the cap and not reached for.
    expect(ids(r)).toEqual(["cascais"]);
    expect(r.place?.beyondCap).toBe(false);
    expect(line(r, "place", "Lisbon")).toBe("1 therapist near Lisbon");
  });

  it("past the cap: the nearest 3 anyway, and the line says nobody is within 150 miles", () => {
    const r = facetDirectory(MADRID, placeIn(LISBON, LISBON_BOX));
    expect(r.total).toBe(3);
    expect(r.place?.beyondCap).toBe(true);
    expect(line(r, "place", "Lisbon")).toBe("No therapists within 150 miles of Lisbon. The nearest are in Madrid.");
  });

  it("the place's own name is read from Nominatim, for the line", () => {
    expect(parsePlaceResult([{ class: "boundary", name: "Lisboa", lat: "38.7", lon: "-9.1" }])?.name).toBe("Lisboa");
    expect(parsePlaceResult([{ class: "place", lat: "38.7", lon: "-9.1" }])?.name).toBeUndefined();
  });

  it("worldwide, a word is never a house or an obscure place (\"grief\" is not Good Grief, Idaho)", () => {
    // Nominatim's answer for "grief", trimmed.
    const grief = [
      { class: "tourism", type: "artwork", name: "Grief", lat: "51.47", lon: "-0.21", importance: 0.0001 },
      { class: "place", type: "isolated_dwelling", name: "Good Grief", lat: "48.7", lon: "-116.3", importance: 0.19 },
      { class: "place", type: "island", name: "Grief Island", lat: "52.2", lon: "-128.1", importance: 0.17 },
    ];
    expect(parsePlaceResult(grief, { world: true })).toBeNull();
    expect(parsePlaceResult([{ class: "boundary", type: "administrative", name: "Lisboa", lat: "38.7", lon: "-9.1", importance: 0.78 }], { world: true })?.name).toBe("Lisboa");
    // The GB lookup is unchanged: a hamlet is a place somebody may live.
    expect(parsePlaceResult([{ class: "place", type: "hamlet", name: "Knowles", lat: "55", lon: "-1.6", importance: 0.1 }])).not.toBeNull();
  });
});

describe("Search this area: the map's box alone", () => {
  const AREA = { south: 51.4, north: 51.6, west: -0.3, east: 0.1 };
  const POP = [m("in", 51.5, -0.1), m("in2", 51.45, -0.2), m("out", 52.5, -0.1)];

  it("lists only the points inside, nearest the middle first", () => {
    const r = facetDirectory(POP, { box: AREA });
    expect(ids(r)).toEqual(["in", "in2"]);
    expect(r.place).toBeNull();
    expect(directoryCountLine({ kind: "area", total: r.total })).toBe("2 therapists in this area");
  });
});

describe("directoryCountLine: one count, said one way", () => {
  it("says each kind of search in its own words", () => {
    expect(directoryCountLine({ kind: "none", total: 154 })).toBe("154 therapists");
    expect(directoryCountLine({ kind: "name", total: 2, label: "Knowles" })).toBe("2 therapists named “Knowles”");
    expect(directoryCountLine({ kind: "name", total: 1, label: "Alan Knowles" })).toBe("1 therapist named “Alan Knowles”");
    expect(directoryCountLine({ kind: "text", total: 3, label: "grief" })).toBe("3 therapists match “grief”");
    expect(directoryCountLine({ kind: "text", total: 1, label: "grief" })).toBe("1 therapist matches “grief”");
    expect(directoryCountLine({ kind: "point", total: 12, label: "your location", nearestMiles: 0.4 })).toBe("12 therapists near your location");
    expect(directoryCountLine({ kind: "point", total: 12, label: "SW1A 2AA", nearestMiles: 0.4 })).toBe("12 therapists near SW1A 2AA");
    expect(directoryCountLine({ kind: "place", total: 77, label: "London", inside: 77 })).toBe("77 therapists in London");
    expect(directoryCountLine({ kind: "area", total: 12 })).toBe("12 therapists in this area");
    expect(directoryCountLine({ kind: "area", total: 1 })).toBe("1 therapist in this area");
  });

  it("names one place, or several, past the cap", () => {
    const base = { kind: "place" as const, label: "Lisbon", beyondCap: true, capMiles: 150 };
    expect(directoryCountLine({ ...base, total: 1, nearestPlaces: ["Madrid"] })).toBe("No therapists within 150 miles of Lisbon. The nearest is in Madrid.");
    expect(directoryCountLine({ ...base, total: 3, nearestPlaces: ["Porto", "Madrid", "London"] })).toBe(
      "No therapists within 150 miles of Lisbon. The nearest are in Porto, Madrid and London.",
    );
  });

  it("with no results, says what found nobody", () => {
    expect(directoryCountLine({ kind: "text", total: 0, label: "zzqxv" })).toBe("No therapists match “zzqxv”");
    expect(directoryCountLine({ kind: "area", total: 0, filtered: true })).toBe("No therapists in this area match these filters");
    expect(directoryCountLine({ kind: "area", total: 0 })).toBe("No therapists in this area");
    expect(directoryCountLine({ kind: "none", total: 0, filtered: true })).toBe("No therapists match these filters");
  });
});

describe("formatPostcode: a postcode as it is written", () => {
  it("capitals and one space before the inward code", () => {
    expect(formatPostcode("sw1a2aa")).toBe("SW1A 2AA");
    expect(formatPostcode("SW1A 2AA")).toBe("SW1A 2AA");
    expect(formatPostcode(" sw1a  1aa ")).toBe("SW1A 1AA");
    expect(formatPostcode("n5")).toBe("N5");
    expect(formatPostcode("London")).toBe("London");
  });
});
