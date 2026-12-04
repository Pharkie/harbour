
import { describe, expect, it } from "vitest";

import { basemapFor, basemapStyles, basemapStyleUrl } from "../../src/lib/basemap.js";

/**
 * The basemap switch, pinned.
 *
 * 🛑 THE KEYED BRANCH HAS NEVER RUN ANYWHERE. No checkout has a
 * `PUBLIC_CARTO_BASEMAP_KEY`, so nothing in the app exercises the CARTO path —
 * it is kept warm on purpose (CARTO has said it intends to key its vector tiles
 * too), and a warm path nothing executes is a path that rots. These assertions
 * are the only thing standing between "kept deliberately" and "quietly broken by
 * the next refactor".
 *
 * What they do NOT prove is that CARTO accepts `?key=` on the `gl/` style path —
 * that needs a real key and is called out in src/lib/basemap.ts as the first
 * thing to check on the day one is set. These pin the shape, not the vendor.
 */
describe("basemap provider selection", () => {
  it("draws OpenFreeMap when there is no key — the normal, shipped state", () => {
    expect(basemapStyleUrl(false)).toBe("https://tiles.openfreemap.org/styles/positron");
    expect(basemapStyleUrl(true)).toBe("https://tiles.openfreemap.org/styles/dark");
    // An empty string is what an unset env var looks like after a `?? ""`
    // somewhere upstream, and it must not select the keyed provider and then
    // send CARTO `?key=`.
    expect(basemapStyleUrl(false, "")).toBe("https://tiles.openfreemap.org/styles/positron");
  });

  it("switches to CARTO and carries the key when one is set", () => {
    expect(basemapStyleUrl(false, "abc123")).toBe(
      "https://basemaps.cartocdn.com/gl/positron-gl-style/style.json?key=abc123",
    );
    expect(basemapStyleUrl(true, "abc123")).toBe(
      "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json?key=abc123",
    );
  });

  it("escapes the key rather than letting it forge the query string", () => {
    expect(basemapStyleUrl(false, "a b&c=d")).toContain("?key=a%20b%26c%3Dd");
  });

  it("credits whoever actually served the tiles", () => {
    // Attribution is a licence obligation, not decoration, and the failure mode
    // is silent: swap the provider, keep the old line, and the map credits a
    // company that had nothing to do with it. OpenStreetMap must be named either
    // way — it is the data underneath both.
    expect(basemapFor().attribution).toContain("OpenFreeMap");
    expect(basemapFor().attribution).toContain("OpenMapTiles");
    expect(basemapFor().attribution).toContain("openstreetmap.org/copyright");
    expect(basemapFor().attribution).not.toContain("carto.com");

    expect(basemapFor("abc123").attribution).toContain("carto.com");
    expect(basemapFor("abc123").attribution).toContain("openstreetmap.org/copyright");
    expect(basemapFor("abc123").attribution).not.toContain("OpenFreeMap");
  });

  it("hands the maps the provider's styles, or one style for both themes when one is set", () => {
    expect(basemapStyles()).toEqual({ light: basemapStyleUrl(false), dark: basemapStyleUrl(true), attribution: basemapFor().attribution });
    expect(basemapStyles("abc123").dark).toBe(basemapStyleUrl(true, "abc123"));
    expect(basemapStyles(undefined, "http://127.0.0.1:9/style.json")).toEqual({ light: "http://127.0.0.1:9/style.json", dark: "http://127.0.0.1:9/style.json", attribution: "" });
  });
});
