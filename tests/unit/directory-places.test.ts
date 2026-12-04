import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import { SHAPE_MAX_BYTES, nominatimSearchUrl, parseNominatim, resetDirectoryPlacesForTests, simplifyShape, ukPlaceList } from "../../src/services/directory-places.js";

// Reading Nominatim's jsonv2 answers into Find a Therapist's place candidates
// (docs/find-a-therapist-spec.md, 2.1 and 2.4). The lookups themselves run
// against the e2e fake geocoder (tests/e2e/find-a-therapist-*.spec.ts).

const answer = (over: Record<string, unknown>) => ({ category: "place", type: "town", addresstype: "town", lat: "53.45", lon: "-2.11", name: "Denton", importance: 0.5, address: { country: "United Kingdom", country_code: "gb" }, ...over });

describe("parseNominatim", () => {
  it("keeps only places and boundaries, never a station or a business", () => {
    expect(parseNominatim([answer({ category: "railway", type: "station" }), answer({ category: "amenity", type: "school" })], false)).toEqual([]);
  });

  it("reads the kind, the county the line may name it by, the population and the English name", () => {
    const [p] = parseNominatim([answer({ address: { town: "Denton", county: "Greater Manchester", country: "United Kingdom", country_code: "gb" }, extratags: { population: "36591" } })], false);
    expect(p).toMatchObject({ name: "Denton", kind: "town", uk: true, county: "Greater Manchester", population: 36591 });
    const [lisbon] = parseNominatim([answer({ category: "boundary", type: "administrative", addresstype: "city", name: "Lisboa", namedetails: { "name:en": "Lisbon" }, extratags: { capital: "yes" }, address: { country: "Portugal", country_code: "pt" } })], true);
    expect(lisbon).toMatchObject({ english: "Lisbon", kind: "capital", uk: false });
  });

  it("passes over a level that repeats the place's own name (Perth and Kinross, for Scotland)", () => {
    const [perth] = parseNominatim([answer({ addresstype: "city", name: "Perth", address: { city: "Perth", county: "Perth and Kinross", state: "Scotland", country_code: "gb" } })], false);
    expect(perth?.county).toBe("Scotland");
  });

  it("reads Middlesex and Yorkshire, Nominatim's traditional boundaries, and North Yorkshire, a ceremonial one, as counties", () => {
    const shape = { type: "Polygon", coordinates: [[[-0.5, 51.4], [-0.1, 51.4], [-0.1, 51.7], [-0.5, 51.7], [-0.5, 51.4]]] };
    const trad = (name: string) => answer({ category: "boundary", type: "traditional", addresstype: "traditional", name, geojson: shape, address: { traditional: name, state: "England", country_code: "gb" }, extratags: { designation: "historic_county" } });
    const [middlesex, yorkshire, north] = parseNominatim([trad("Middlesex"), trad("Yorkshire"), answer({ category: "boundary", type: "ceremonial", addresstype: "ceremonial", name: "North Yorkshire", geojson: shape, address: { state: "England", country_code: "gb" } })], false);
    expect([middlesex?.kind, yorkshire?.kind, north?.kind]).toEqual(["county", "county", "county"]);
    expect(middlesex?.shape).toBeDefined();
  });

  it("worldwide, never a minor place abroad (\"grief\" is not Good Grief, Idaho)", () => {
    expect(parseNominatim([answer({ type: "isolated_dwelling", addresstype: "isolated_dwelling", name: "Good Grief", importance: 0.19, address: { country_code: "us" } })], true)).toEqual([]);
  });
});

describe("simplifyShape", () => {
  it("keeps a boundary under about 50 KB, closed", () => {
    const ring = Array.from({ length: 20_000 }, (_, i) => [Math.cos(i / 3000) * 2, Math.sin(i / 3000) * 2] as [number, number]);
    ring.push(ring[0]!);
    const s = simplifyShape({ type: "Polygon", coordinates: [ring] });
    expect(s).toBeDefined();
    expect(JSON.stringify(s).length).toBeLessThanOrEqual(SHAPE_MAX_BYTES);
    const out = (s as { coordinates: [number, number][][] }).coordinates[0]!;
    expect(out[0]).toEqual(out[out.length - 1]);
  });

  it("is no shape for a point", () => {
    expect(simplifyShape({ type: "Point", coordinates: [0, 0] })).toBeUndefined();
  });
});

// The real services' answers, captured (tests/fixtures/geocode/README.md). The
// e2e fake geocoder is written from these; a parse that drops them is a place
// search that finds nothing on the beta.
const FIXTURES = new URL("../fixtures/geocode/", import.meta.url);
const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(name, FIXTURES), "utf8"));

describe("the real geocoders, by default", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    resetDirectoryPlacesForTests();
  });
  const noOverrides = () => {
    for (const name of ["DIRECTORY_NOMINATIM_BASE_URL", "NOMINATIM_BASE_URL", "DIRECTORY_POSTCODES_IO_BASE_URL", "POSTCODES_IO_BASE_URL"]) vi.stubEnv(name, "");
  };

  it("asks OpenStreetMap's Nominatim for jsonv2 with the details it reads", () => {
    noOverrides();
    const uk = new URL(nominatimSearchUrl("greater london", true));
    expect(uk.origin + uk.pathname).toBe("https://nominatim.openstreetmap.org/search");
    expect(Object.fromEntries(uk.searchParams)).toMatchObject({ q: "greater london", format: "jsonv2", addressdetails: "1", extratags: "1", namedetails: "1", polygon_geojson: "1", "accept-language": "en", countrycodes: "gb" });
    expect(new URL(nominatimSearchUrl("denton", false)).searchParams.has("countrycodes")).toBe(false);
  });

  it("reads Nominatim's real UK answer for London as Greater London, the capital, with its boundary", () => {
    const places = parseNominatim(fixture("directory-nominatim-london-gb.json"), false);
    expect(places.length).toBeGreaterThan(0);
    const london = places.find((p) => p.english === "London")!;
    expect(london).toMatchObject({ name: "Greater London", kind: "capital", uk: true });
    expect(london.shape).toBeDefined();
  });

  it("reads Nominatim's real world answer for Denton, the UK's and America's", () => {
    const places = parseNominatim(fixture("directory-nominatim-denton-world.json"), true);
    expect(places.some((p) => p.uk && p.name === "Denton" && p.kind === "town")).toBe(true);
    expect(places.some((p) => !p.uk && p.country === "United States")).toBe(true);
  });

  it("asks postcodes.io's place list and reads its real answer", async () => {
    noOverrides();
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(fixture("directory-postcodesio-places-denton.json")), { status: 200 });
    });
    const list = await ukPlaceList("Denton");
    expect(urls).toEqual(["https://api.postcodes.io/places?q=denton&limit=20"]);
    expect(list?.length).toBeGreaterThan(0);
    expect(list!.every((p) => p.uk && p.name.includes("Denton"))).toBe(true);
    expect(list!.filter((p) => p.name === "Denton").length).toBeGreaterThan(1);
  });
});
