import { describe, expect, it } from "vitest";
import { barPath, chartDomain, labelsShown, niceTicks, percentOf } from "../../src/lib/chart-scale.js";
import { COUNTRIES } from "../../src/lib/countries.js";
import { COUNTRY_CENTROIDS } from "../../src/lib/country-centroids.js";

describe("chart scales", () => {
  it("ticks are round numbers covering the range", () => {
    expect(niceTicks(0, 636)).toEqual([0, 200, 400, 600, 800]);
    expect(niceTicks(0, 10)).toEqual([0, 2.5, 5, 7.5, 10]);
    expect(niceTicks(0, 0)).toEqual([0, 1]);
  });

  it("columns start at zero; a line fits its data", () => {
    expect(chartDomain([550, 636], true).lo).toBe(0);
    const line = chartDomain([550, 636], false);
    expect(line.lo).toBeGreaterThan(400);
    expect(line.hi).toBeGreaterThanOrEqual(636);
  });

  it("thins labels from the latest, never dropping it", () => {
    const shown = labelsShown(12, 5);
    expect(shown.at(-1)).toBe(true);
    expect(shown.filter(Boolean).length).toBeLessThanOrEqual(5);
    expect(labelsShown(3, 10)).toEqual([true, true, true]);
  });

  it("percentages and bar outlines", () => {
    expect(percentOf(1, 3)).toBe(33);
    expect(percentOf(1, 0)).toBe(0);
    expect(barPath(0, 0, 10, 0)).toBe("");
    expect(barPath(0, 0, 10, 20)).toMatch(/^M0,20/);
  });
});

describe("country centroids", () => {
  // A country the picker offers but the map has no point for would drop off
  // the map into the "Not on the map" line for no reason.
  it("has a point for every country the register can hold", () => {
    expect(COUNTRIES.filter((c) => !COUNTRY_CENTROIDS[c])).toEqual([]);
  });

  it("every point is a longitude and a latitude", () => {
    for (const [name, [lon, lat]] of Object.entries(COUNTRY_CENTROIDS)) {
      expect(Math.abs(lon), name).toBeLessThanOrEqual(180);
      expect(Math.abs(lat), name).toBeLessThanOrEqual(90);
    }
  });
});
