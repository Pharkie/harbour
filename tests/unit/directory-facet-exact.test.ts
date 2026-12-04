import { describe, expect, it } from "vitest";
import { reg } from "./_registers";

import { ACCESS_OPTIONS, ALSO_TRAINED_IN_OPTIONS, AREAS_OF_EXPERIENCE_OPTIONS, CONCESSION_OPTIONS, SPECIALIST_TRAINING_OPTIONS } from "../../src/lib/directory-fields.js";
import { CLIENT_TYPE_OPTIONS, IN_PERSON, SETTING_OPTIONS, WORK_TYPE_OPTIONS } from "../../src/lib/member-options.js";
import { facetDirectory, type DirectoryEntry, type DirectoryFacets, type DirectoryFilters } from "../../src/services/directory.js";

// 🛑 THE NUMBER BESIDE AN OPTION IS WHAT TICKING IT GIVES.
// On the beta, SW1A 2AA showed "UKCP 5" and ticking it listed 10: the area was
// widened AFTER the ticks, so every tick moved it. The place now decides the
// area and the ticks only narrow inside it. This walks every option of every
// group, for every kind of search, and ticks it.

const EPOCH = new Date("2026-01-01T00:00:00Z");

// A deterministic register: most in and around London, some in Brighton and
// Manchester, a few far north. Attributes spread by a seeded generator so every
// group has options at several sizes.
let seed = 7;
const rand = () => {
  seed = (seed * 1103515245 + 12345) % 2 ** 31;
  return seed / 2 ** 31;
};
const pick = <T,>(xs: readonly T[], p = 0.35): T[] => xs.filter(() => rand() < p);
const one = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;

const CENTRES = [
  { lat: 51.53, lng: -0.1, spread: 0.12, n: 70, town: "London, UK", country: "United Kingdom" },
  { lat: 50.83, lng: -0.14, spread: 0.05, n: 15, town: "Brighton, UK", country: "United Kingdom" },
  { lat: 53.48, lng: -2.24, spread: 0.08, n: 12, town: "Manchester, UK", country: "United Kingdom" },
  { lat: 56.0, lng: -3.2, spread: 0.3, n: 6, town: "Edinburgh, UK", country: "United Kingdom" },
  // About 95 miles from Penzance: nobody near it, but within reach.
  { lat: 50.72, lng: -3.53, spread: 0.06, n: 14, town: "Exeter, UK", country: "United Kingdom" },
  { lat: 48.86, lng: 2.35, spread: 0.05, n: 4, town: "Paris, France", country: "France" },
];
const LANGS = ["English", "Polish", "Italian", "Spanish", "Greek"];

const POP: DirectoryEntry[] = CENTRES.flatMap((c, ci) =>
  Array.from({ length: c.n }, (_, i): DirectoryEntry => {
    const id = `m${ci}-${i}`;
    const settings = pick(SETTING_OPTIONS, 0.6);
    return {
      id,
      slug: id,
      name: `Person ${id}`,
      first: "Person",
      last: id,
      registeredWith: reg(one(["UKCP", "BACP", "HCPC"])),
      memberOf: [],
      town: c.town,
      country: c.country,
      settings,
      clientTypes: pick(CLIENT_TYPE_OPTIONS, 0.4),
      workTypes: pick(WORK_TYPE_OPTIONS, 0.4),
      tradingName: "",
      website: "",
      languages: ["English", ...pick(LANGS.slice(1), 0.15)].join(", "),
      bio: "",
      feePerSession: "",
      concessionaryRate: rand() < 0.1 ? "£40" : "",
      concessions: pick(CONCESSION_OPTIONS, 0.2),
      areasOfExperience: pick(AREAS_OF_EXPERIENCE_OPTIONS, 0.2),
      access: settings.includes(IN_PERSON) ? pick(ACCESS_OPTIONS, 0.3) : [],
      lat: c.lat + (rand() - 0.5) * c.spread,
      lng: c.lng + (rand() - 0.5) * c.spread * 1.6,
      hasPhoto: false,
      updatedAt: EPOCH,
      alsoTrainedIn: pick(ALSO_TRAINED_IN_OPTIONS, 0.15),
      specialistTrainings: pick(SPECIALIST_TRAINING_OPTIONS, 0.15),
    };
  }),
);

const N5 = { lat: 51.5589, lng: -0.0926 };
/** A place with a boundary, drawn as its rectangle (docs/find-a-therapist-spec.md 2.2: inside is the shape). */
const placeIn = (centre: { lat: number; lng: number }, b: { south: number; north: number; west: number; east: number }): DirectoryFilters => ({
  place: {
    centre,
    shape: { type: "Polygon", coordinates: [[[b.west, b.south], [b.east, b.south], [b.east, b.north], [b.west, b.north], [b.west, b.south]]] },
    boundary: "settlement",
  },
});
const LONDON = placeIn({ lat: 51.5073, lng: -0.1277 }, { south: 51.2868, north: 51.6919, west: -0.5104, east: 0.334 });
const PENZANCE = placeIn({ lat: 50.1188, lng: -5.5376 }, { south: 50.1, north: 50.14, west: -5.57, east: -5.5 });
const POINT_N5: DirectoryFilters = { place: { centre: N5 } };
const MAP_AREA = { south: 51.45, north: 51.6, west: -0.25, east: 0.05 };

const SEARCHES: Record<string, DirectoryFilters> = {
  "no search": {},
  "postcode SW1A 2AA": POINT_N5,
  London: LONDON,
  "Penzance (nobody near)": PENZANCE,
  "map area": { box: MAP_AREA },
  "SW1A 2AA within 10 miles": { ...POINT_N5, radiusMiles: 10 },
};

// What is already ticked when the reader comes to the rail.
const TICKS: Record<string, DirectoryFilters> = {
  nothing: {},
  "UKCP": { registeredWith: ["UKCP"] },
  "In person": { setting: [IN_PERSON] },
  "In person + an access feature": { setting: [IN_PERSON], access: [ACCESS_OPTIONS[0]!] },
  "Polish + a concession": { languages: ["Polish"], fees: [CONCESSION_OPTIONS[0]!] },
  "a modality + a specialist training": { alsoTrainedIn: [ALSO_TRAINED_IN_OPTIONS[0]!], specialistTrainings: [SPECIALIST_TRAINING_OPTIONS[0]!] },
};

const GROUPS = ["country", "setting", "clientTypes", "workTypes", "registeredWith", "memberOf", "languages", "areasOfExperience", "alsoTrainedIn", "specialistTrainings", "fees", "access"] as const satisfies readonly (keyof DirectoryFacets & keyof DirectoryFilters)[];

/** Every shown option of every group (or of `groups`), ticked in addition to
 *  `ticks`: its number must be the list that tick gives. Returns the
 *  mismatches and how many options were checked. */
function walk(search: DirectoryFilters, ticks: DirectoryFilters, groups: readonly (typeof GROUPS)[number][] = GROUPS): { wrong: string[]; checked: number; total: number } {
  const now = facetDirectory(POP, { ...search, ...ticks, limit: 0 });
  const wrong: string[] = [];
  let checked = 0;
  for (const group of groups) {
    // Access is offered only beneath a ticked In person.
    if (group === "access" && !(ticks.setting ?? []).includes(IN_PERSON)) continue;
    const already = (ticks[group] as string[] | undefined) ?? [];
    for (const option of now.facets[group]) {
      // The page hides an option at 0 unless it is ticked.
      if (option.count === 0 && !option.selected) continue;
      // Every group but Country narrows: no number is bigger than the list.
      if (group !== "country" && option.count > now.total) wrong.push(`${group} “${option.value}” shows ${option.count}, more than the list's ${now.total}`);
      if (option.selected) {
        // A ticked option's number is the list.
        if (option.count !== now.total) wrong.push(`${group} “${option.value}” (ticked) shows ${option.count}, the list has ${now.total}`);
        continue;
      }
      checked++;
      if (group === "country") {
        // Country means either: its number is that country's own therapists,
        // never added to the ticks', and ticking it adds exactly them.
        const alone = facetDirectory(POP, { ...search, ...ticks, country: [option.value], limit: 0 }).total;
        if (alone !== option.count) wrong.push(`country “${option.value}” shows ${option.count}, it alone lists ${alone}`);
        const after = facetDirectory(POP, { ...search, ...ticks, country: [...already, option.value], limit: 0 }).total;
        const was = already.length === 0 ? 0 : now.total;
        if (after !== was + option.count) wrong.push(`country “${option.value}”: ticking it gives ${after}, not ${was} + ${option.count}`);
        continue;
      }
      // Ticking a sibling adds it to the group's ticks: both (4.2).
      const after = facetDirectory(POP, { ...search, ...ticks, [group]: [...already, option.value], limit: 0 });
      if (after.total !== option.count) wrong.push(`${group} “${option.value}” shows ${option.count}, ticking it gives ${after.total}`);
    }
  }
  return { wrong, checked, total: now.total };
}

describe("ticking an option gives exactly the number it showed", () => {
  for (const [searchName, search] of Object.entries(SEARCHES)) {
    for (const [tickName, ticks] of Object.entries(TICKS)) {
      it(`${searchName}, with ${tickName} ticked`, () => {
        const { wrong, checked, total } = walk(search, ticks);
        // A search the ticks have emptied has nothing left to offer.
        if (total > 0) expect(checked).toBeGreaterThan(0);
        expect(wrong).toEqual([]);
      });
    }
  }
});

describe("a second and third tick in the same group, then unticked out of order", () => {
  // In every group: tick three of its options one by one, then untick the
  // middle one and then the first, walking every option of that group at each
  // step. Access is walked beneath In person. The other groups beside a tick
  // are walked by the block above, and a point, a boundary and a map area
  // cover the three ways a search draws its area.
  const MULTI = ["postcode SW1A 2AA", "London", "map area"] as const;
  for (const searchName of MULTI) {
    const search = SEARCHES[searchName]!;
    for (const group of GROUPS) {
      it(`${searchName}: ${group}`, () => {
        const base: DirectoryFilters = group === "access" ? { setting: [IN_PERSON] } : {};
        const shown = facetDirectory(POP, { ...search, ...base, limit: 0 }).facets[group].filter((o) => o.count > 0).map((o) => o.value);
        const [a, b, c] = shown;
        if (a == null) return;
        const steps = [[a], [a, b], [a, b, c], [a, c], [c]].map((xs) => xs.filter((x): x is string => x != null));
        const wrong: string[] = [];
        for (const ticked of steps) {
          const r = walk(search, { ...base, [group]: ticked }, [group]);
          wrong.push(...r.wrong.map((w) => `[${ticked.join(" + ")}] ${w}`));
        }
        expect(wrong).toEqual([]);
      });
    }
  }
});

describe("the area is the place's, whatever is ticked", () => {
  const located = (filters: DirectoryFilters) => facetDirectory(POP, { ...filters, limit: 1000 });
  const predicates: Record<string, { ticks: DirectoryFilters; keep: (e: DirectoryEntry) => boolean }> = {
    UKCP: { ticks: { registeredWith: ["UKCP"] }, keep: (e) => e.registeredWith.some((r) => r.key === "UKCP") },
    Polish: { ticks: { languages: ["Polish"] }, keep: (e) => e.languages.split(", ").includes("Polish") },
    Online: { ticks: { setting: ["Online"] }, keep: (e) => e.settings.includes("Online") },
  };
  for (const [searchName, search] of Object.entries(SEARCHES)) {
    for (const [tickName, { ticks, keep }] of Object.entries(predicates)) {
      it(`${searchName}: ticking ${tickName} keeps the area and narrows inside it`, () => {
        const before = located(search);
        const after = located({ ...search, ...ticks });
        expect(after.radiusMiles).toBe(before.radiusMiles);
        expect(after.place?.reachMiles ?? null).toBe(before.place?.reachMiles ?? null);
        expect(after.place?.nearestMiles ?? null).toBe(before.place?.nearestMiles ?? null);
        expect(after.entries.map((e) => e.id).sort()).toEqual(before.entries.filter(keep).map((e) => e.id).sort());
      });
    }
  }
});

describe("the area reaches to the 10th-nearest, rounded up to the mile (2.3)", () => {
  it("a postcode reaches its 10th-nearest listed therapist's distance, rounded up", () => {
    const r = facetDirectory(POP, { ...POINT_N5, limit: 1000 });
    const tenth = [...r.entries.map((e) => e.distanceMiles!)].sort((a, b) => a - b)[9]!;
    // The rows show miles to one decimal place, so the 10th's own distance is within 0.05 of it.
    expect(Math.abs(r.place!.reachMiles! - Math.max(1, Math.ceil(tenth)))).toBeLessThanOrEqual(1);
    expect(r.total).toBeGreaterThanOrEqual(10);
  });

  it("London with more than 10 inside is its own boundary, no reach", () => {
    const r = facetDirectory(POP, LONDON);
    expect(r.place?.reachMiles).toBeNull();
    expect(r.place?.inside).toBe(r.total);
  });

  it("Penzance has nobody within 25 miles, whatever is ticked", () => {
    expect(facetDirectory(POP, PENZANCE).place?.nearestMiles).toBeGreaterThan(25);
    expect(facetDirectory(POP, { ...PENZANCE, registeredWith: ["UKCP"] }).place?.nearestMiles).toBeGreaterThan(25);
  });

  it("a short filtered list is offered the next step that finds more", () => {
    // Ten English speakers within a mile and a half, one Greek speaker at 4.
    const base = POP[0]!;
    const at = (id: string, miles: number, languages: string) => ({ ...base, id, slug: id, languages, lat: N5.lat + miles / 69.05, lng: N5.lng });
    const pop = [...Array.from({ length: 10 }, (_, i) => at(`e${i}`, 0.2 + i * 0.13, "English")), at("greek", 4, "English, Greek")];
    const narrow = { ...POINT_N5, languages: ["Greek"] };
    const r = facetDirectory(pop, narrow);
    expect(r.total).toBe(0);
    expect(r.place?.reachMiles).toBe(2);
    const step = r.place?.widenMiles;
    expect(step).not.toBeNull();
    expect(step).toBe(5);
    expect(facetDirectory(pop, { ...narrow, radiusMiles: step! }).total).toBe(1);
  });
});

describe("whether a group shows is the register's, not the result's", () => {
  it("a two-person map area reports the same reach per group as the whole register", () => {
    const tiny = { south: 51.52, north: 51.54, west: -0.12, east: -0.08 };
    expect(facetDirectory(POP, { box: tiny }).register).toEqual(facetDirectory(POP).register);
  });
});

describe("a tick never reorders its group", () => {
  // Re-sorted by the live numbers, the box just ticked jumped down the group
  // and the next tap in the same place ticked its neighbour (QA, 3 Nov 2026).
  for (const [searchName, search] of Object.entries(SEARCHES)) {
    it(`${searchName}: every group keeps one order through ticks`, () => {
      const base: DirectoryFilters = { setting: [IN_PERSON] };
      const order = (f: DirectoryFilters) => {
        const r = facetDirectory(POP, { ...search, ...f, limit: 0 }).facets;
        return Object.fromEntries(GROUPS.map((g) => [g, r[g].map((o) => o.value)]));
      };
      const before = order(base);
      const everyone = facetDirectory(POP, { limit: 0 }).facets;
      const canon = Object.fromEntries(GROUPS.map((g) => [g, everyone[g].map((o) => o.value)]));
      for (const group of GROUPS) {
        const [a, b] = before[group]!;
        if (a == null || b == null) continue;
        // An option the list holds nobody for leaves, and one it now holds
        // returns (4.3); either way every option keeps its one place in the
        // register's order (`canon`).
        const kept = (after: Record<string, string[]>) => Object.fromEntries(GROUPS.map((g) => [g, canon[g]!.filter((v) => after[g]!.includes(v))]));
        const one = order({ ...base, [group]: [b] });
        expect(one, `${group} after ticking ${b}`).toEqual(kept(one));
        const two = order({ ...base, [group]: [b, a] });
        expect(two, `${group} after ticking ${b} and ${a}`).toEqual(kept(two));
      }
    });
  }
});
