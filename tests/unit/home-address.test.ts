import { describe, expect, it } from "vitest";

import { placementOf, placementQuery, UNPLACED_HOME } from "../../src/services/home-address.js";

/**
 * WHICH PROVIDER AN ADDRESS GOES TO, AND WHAT A "NOWHERE" FROM IT MEANS.
 * Pure: `placementQuery` and `placementOf` touch no database
 * and no network, so the routing rule the backfill, every save and the
 * office's Retry all share is pinned here without a provider in the loop.
 */
describe("placementQuery — the routing rule", () => {
  it("sends a UK postcode to the postcode service, on its own", () => {
    expect(placementQuery({ postcode: "SW1A 1AA", town: "London", country: "United Kingdom" })).toEqual({ route: "postcode", query: "SW1A 1AA" });
  });

  it("sends a Crown Dependency postcode to Nominatim with its own country, never the typed one", () => {
    // Channel Islands members carry "United Kingdom" (the WordPress default).
    // Jersey is the country the query carries, so the answer is
    // "St Helier, Jersey" and the placed country is Jersey.
    expect(placementQuery({ postcode: "JE2 3JS", town: "St Helier", country: "United Kingdom" })).toEqual({ route: "town", query: "St Helier, Jersey" });
    expect(placementQuery({ postcode: "GY12DW", town: "St Peter Port", country: "United Kingdom" })).toEqual({ route: "town", query: "St Peter Port, Guernsey" });
    // No town: the postcode itself is the query, with the dependency.
    expect(placementQuery({ postcode: "IM1 1AA", town: null, country: null })).toEqual({ route: "town", query: "IM1 1AA, Isle of Man" });
  });

  it("sends a bare town to Nominatim with the typed country", () => {
    expect(placementQuery({ postcode: null, town: "Athens", country: "Greece" })).toEqual({ route: "town", query: "Athens, Greece" });
    expect(placementQuery({ postcode: "", town: "Est Harlow, Nova Scotia", country: "Canada" })).toEqual({ route: "town", query: "Est Harlow, Nova Scotia, Canada" });
    expect(placementQuery({ postcode: null, town: "Edinburgh", country: "" })).toEqual({ route: "town", query: "Edinburgh" });
  });

  it("has nothing to send for a record with neither postcode nor town", () => {
    expect(placementQuery({ postcode: null, town: null, country: "United Kingdom" })).toBeNull();
    expect(placementQuery({ postcode: "  ", town: "", country: null })).toBeNull();
  });
});

describe("placementOf — the six columns an answer sets", () => {
  const now = new Date("2026-09-06T10:00:00Z");

  it("records the point, the country and the attempt on a hit", () => {
    const p = placementOf({ point: { lat: 49.18, lng: -2.11 }, source: "live", displayName: "St Helier, Jersey", country: "Jersey", nation: null, region: null }, "town", now);
    expect(p).toEqual({ latitude: 49.18, longitude: -2.11, placedCountry: "Jersey", placedNation: null, placedRegion: null, placedAttemptedAt: now, placedFailure: null });
  });

  it("keeps the nation for the UK only", () => {
    const uk = placementOf({ point: { lat: 51.5, lng: -0.14 }, source: "cache", displayName: null, country: "United Kingdom", nation: "England", region: "London" }, "postcode", now);
    expect(uk.placedNation).toBe("England");
    expect(uk.placedRegion).toBe("London");
    const ie = placementOf({ point: { lat: 52.6, lng: -9.6 }, source: "cache", displayName: null, country: "Ireland", nation: "Scotland", region: "Munster" }, "town", now);
    expect(ie.placedNation, "a nation outside the UK is nobody's").toBeNull();
  });

  it("names the route's own 'no' when the provider answered nowhere", () => {
    const miss = { point: null, source: "live" as const, displayName: null, country: null, nation: null, region: null };
    expect(placementOf(miss, "postcode", now)).toEqual({ ...UNPLACED_HOME, placedAttemptedAt: now, placedFailure: "postcode_unknown" });
    expect(placementOf(miss, "town", now)).toEqual({ ...UNPLACED_HOME, placedAttemptedAt: now, placedFailure: "town_not_found" });
    expect(placementOf({ ...miss, source: "cache" }, "town", now).placedFailure, "a cached miss is the provider's answer too").toBe("town_not_found");
  });

  it("records 'unavailable' when nobody answered, whichever route", () => {
    const down = { point: null, source: "unavailable" as const, displayName: null, country: null, nation: null, region: null };
    expect(placementOf(down, "postcode", now).placedFailure).toBe("unavailable");
    expect(placementOf(down, "town", now).placedFailure).toBe("unavailable");
    expect(placementOf(down, "town", now).placedAttemptedAt).toEqual(now);
  });
});
