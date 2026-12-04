import { describe, expect, it } from "vitest";

import { knownArea, nationOf } from "../../src/lib/directory-known-places.js";
import {
  PLACE_PAGE_DEFS,
  PLACE_PAGE_MIN,
  RESERVED_DIRECTORY_SLUGS,
  placePageDef,
  placePageHeading,
  placePageSearchRedirect,
} from "../../src/lib/directory-place-pages.js";
import { pagesHolding, pageStands, placeRows, standingPaths, type PlaceCounts } from "../../src/services/directory-place-pages.js";
import { parseNominatim } from "../../src/services/directory-places.js";

// docs/find-a-therapist-spec.md, 14: which places have a page, what it is
// called, and which stand (5 or more inside).

const square = (w: number, s: number, e: number, n: number) => ({ type: "Polygon" as const, coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]] as [number, number][]] });

const counts = (inside: Record<string, number>, online = 0): PlaceCounts => ({
  inside: new Map(Object.entries(inside)),
  online,
  shapes: new Map([
    ["london", square(-0.5, 51.3, 0.3, 51.7)],
    ["camden", square(-0.2, 51.51, -0.1, 51.57)],
    ["south-east-england", square(-1, 50.5, 1.5, 51.25)],
  ]),
});

describe("the places that have a page", () => {
  it("has one slug per place, and none is a reserved address", () => {
    const slugs = PLACE_PAGE_DEFS.map((d) => d.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const r of RESERVED_DIRECTORY_SLUGS) expect(slugs).not.toContain(r);
  });

  it("is Greater London, the boroughs, the regions, three nations and countries abroad, never England or the UK", () => {
    const slugs = new Set(PLACE_PAGE_DEFS.map((d) => d.slug));
    for (const s of ["london", "camden", "kensington-and-chelsea", "south-west-england", "yorkshire-and-the-humber", "scotland", "wales", "northern-ireland", "united-states"]) {
      expect(slugs.has(s), s).toBe(true);
    }
    for (const s of ["england", "united-kingdom", "usa", "kent"]) expect(slugs.has(s), s).toBe(false);
  });

  it("names a page as the heading does", () => {
    expect(placePageHeading(placePageDef("london")!)).toBe("Existential therapists in London");
    expect(placePageHeading(placePageDef("richmond-upon-thames")!)).toBe("Existential therapists in Richmond upon Thames");
    expect(placePageHeading(placePageDef("united-states")!)).toBe("Existential therapists in the United States");
    expect(placePageDef("nowhere")).toBeNull();
  });

  it("knows England's regions to the search as county-sized England areas", () => {
    for (const r of ["south west england", "yorkshire and the humber", "east midlands"]) {
      expect(knownArea(r)).toBe("county");
      expect(nationOf(r)).toBe("England");
    }
  });

  it("reads Nominatim's statistical region as a county-sized area with its boundary", () => {
    const [p] = parseNominatim(
      [
        {
          category: "boundary",
          type: "statistical",
          addresstype: "statistical",
          importance: 0.07,
          lat: "51.0",
          lon: "-2.5",
          name: "South West England",
          address: { statistical: "South West England", country: "United Kingdom", country_code: "gb" },
          geojson: { type: "Polygon", coordinates: [[[-5, 50], [-1.5, 50], [-1.5, 52], [-5, 52], [-5, 50]]] },
        },
      ],
      false,
    );
    expect(p?.kind).toBe("county");
    expect(p?.shape).toBeTruthy();
  });
});

describe("which pages stand", () => {
  it("stands from 5, and not below", () => {
    expect(PLACE_PAGE_MIN).toBe(5);
    expect(pageStands(5)).toBe(true);
    expect(pageStands(4)).toBe(false);
    expect(pageStands(undefined)).toBe(false);
  });

  it("lists only standing places in Places, boroughs under London, Online last", () => {
    const rows = placeRows(counts({ london: 93, camden: 11, hackney: 4, "south-east-england": 26, scotland: 3 }, 5));
    expect(rows.map((r) => r.label)).toEqual(["London", "South East England", "Online"]);
    expect(rows[0]!.children?.map((c) => c.label)).toEqual(["Camden"]);
  });

  it("puts only standing pages in the sitemap", () => {
    expect(standingPaths(counts({ london: 93, camden: 4 }, 4))).toEqual(["/find-a-therapist/in/london"]);
    expect(standingPaths(counts({}, 5))).toEqual(["/find-a-therapist/online"]);
  });

  it("gives a listing's line the smallest places first, standing ones only", () => {
    const c = counts({ london: 93, camden: 11, "south-east-england": 26 });
    expect(pagesHolding([{ lat: 51.54, lng: -0.15 }], c).map((p) => p.name)).toEqual(["Camden", "London"]);
    expect(pagesHolding([{ lat: 51.0, lng: 0.5 }], c).map((p) => p.name)).toEqual(["South East England"]);
    expect(pagesHolding([{ lat: 55, lng: -3 }], c)).toEqual([]);
    expect(pagesHolding([{ lat: 51.54, lng: -0.15 }], counts({ london: 93, camden: 4 })).map((p) => p.name)).toEqual(["London"]);
  });
});

describe("a typed search on a place page", () => {
  const at = (qs: string) => new URL(`https://x.test/find-a-therapist/in/london${qs}`);
  it("stays when the box holds the page's words or the address has no q", () => {
    expect(placePageSearchRedirect(at("?lang=Italian"), "London")).toBeNull();
    expect(placePageSearchRedirect(at("?q=London&lang=Italian"), "London")).toBeNull();
    expect(placePageSearchRedirect(at("?q=london%20"), "London")).toBeNull();
  });
  it("goes to the list page with the ticks kept", () => {
    expect(placePageSearchRedirect(at("?q=Paris&lang=Italian&page=2"), "London")).toBe("/find-a-therapist?q=Paris&lang=Italian");
    expect(placePageSearchRedirect(at("?q="), "London")).toBe("/find-a-therapist?q=");
  });
  it("keeps Online's tick", () => {
    expect(placePageSearchRedirect(new URL("https://x.test/find-a-therapist/online?q=grief"), "", { setting: "Online" })).toBe("/find-a-therapist?q=grief&setting=Online");
  });
});
