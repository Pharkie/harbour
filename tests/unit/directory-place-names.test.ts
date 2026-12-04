import { describe, expect, it } from "vitest";

import { isMinorPlace, otherPlaces, placeLineName, placeNamedBy, rankPlaces, searchWords, type PlaceCandidate } from "../../src/lib/directory-search.js";
import { parseNominatim } from "../../src/services/directory-places.js";
import REAL from "../e2e/_fat-real-places.json";

// docs/find-a-therapist-spec.md 1.2 and 2.1 on Nominatim's own answers
// (tests/e2e/_fat-real-places.json, fetched 8 Nov 2026 with the code's own
// parameters): the typed words and the answer's name read alike ("Isle of",
// "the", "Saint", "&"), a UK place may be followed by its nation or the UK,
// an answer's Welsh or Gaelic name finds it, a city abroad keeps its kind, and
// "Other places called …" lists a town abroad only when it has more people.

const RAW_UK = REAL.raw as unknown as Record<string, unknown[]>;
const RAW_WORLD = REAL.rawWorld as unknown as Record<string, unknown[]>;
const STORED_UK = REAL.uk as unknown as Record<string, (PlaceCandidate & { countryCode?: string })[]>;
const STORED_WORLD = REAL.world as unknown as Record<string, PlaceCandidate[]>;

/** What lookupPlace does with the whole query's answers: "the" set aside before
 *  the geocoder, only answers the words name, one ranking. */
function lookup(q: string, asked?: string) {
  const typed = searchWords(q);
  const words = typed[0] === "the" && typed.length > 1 ? typed.slice(1) : typed;
  const key = asked ?? words.join(" ");
  const answers = [...parseNominatim(RAW_UK[key] ?? [], false), ...parseNominatim(RAW_WORLD[key] ?? [], true)];
  expect(answers.length, `the fixture holds answers for "${key}"`).toBeGreaterThan(0);
  const named = answers.filter((p) => placeNamedBy(p, words));
  if (named.length === 0) return null;
  const ranked = rankPlaces(key, named);
  const chosen = ranked[0]!;
  const others = otherPlaces(chosen, ranked);
  return { chosen, line: placeLineName(chosen, [chosen, ...others]), others, minor: isMinorPlace(chosen) };
}

describe("§2.1 the typed words and the answer's name read alike", () => {
  it.each([
    ["Isle of Wight", "the Isle of Wight"],
    ["isle of wight", "the Isle of Wight"],
    ["Isle of Anglesey", "the Isle of Anglesey"],
    ["Isle of Lewis", "the Isle of Lewis"],
    ["The Wirral", "Wirral"],
    ["Saint Albans", "St Albans"],
    ["Tyne & Wear", "Tyne and Wear"],
    ["Tyne and Wear", "Tyne and Wear"],
  ])("%s is %s, a place, not text", (q, line) => {
    // The fixture holds the geocoder's answers for "tyne wear"; "Tyne and Wear" must name them too.
    const r = lookup(q, q === "Tyne and Wear" ? "tyne wear" : undefined);
    expect(r?.line).toBe(line);
    expect(r?.minor).toBe(false);
  });

  it("Isle of Man is the country, not the hamlet of its name in the UK", () => {
    const r = lookup("Isle of Man")!;
    expect(r.chosen).toMatchObject({ kind: "country", uk: false });
    expect(r.minor).toBe(false);
  });
});

describe("§2.1 a UK place followed by its nation or the UK", () => {
  it.each([["Oxford UK"], ["Cambridge England"]])("%s is the place alone", (q) => {
    const r = lookup(q)!;
    expect(r.line).toBe(q.split(" ")[0]);
    expect(r.chosen.uk).toBe(true);
  });

  it("any of the UK's names, its nation, but not another nation's", () => {
    const oxford = lookup("Oxford UK")!.chosen;
    for (const q of ["Oxford GB", "Oxford Great Britain", "Oxford United Kingdom", "Oxford England"]) expect(placeNamedBy(oxford, searchWords(q)), q).toBe(true);
    expect(placeNamedBy(oxford, searchWords("Oxford Wales"))).toBe(false);
    expect(placeNamedBy(oxford, searchWords("Oxford anxiety"))).toBe(false);
  });
});

describe("§2.1 an answer's other names: Welsh, Gaelic, local", () => {
  it("Caerdydd is Cardiff", () => expect(lookup("Caerdydd")?.chosen.english).toBe("Cardiff"));
  it("Ynys Môn is Anglesey", () => expect(lookup("Ynys Môn")?.line).toMatch(/Anglesey$/));
  it("Leòdhas is the Isle of Lewis", () => {
    const [lewis] = parseNominatim(RAW_UK["isle of lewis"]!, false);
    expect(placeNamedBy(lewis!, searchWords("Leòdhas"))).toBe(true);
  });
});

describe("§2.1 the 10,000 rule weighs UK against abroad only", () => {
  it("Galway, a city abroad of 75,529, stays a city, never a minor place", () => {
    const r = lookup("Galway")!;
    expect(r.chosen).toMatchObject({ kind: "city", uk: false });
    expect(r.minor).toBe(false);
  });

  it("Waterford is Waterford, New Forest; Waterford, Ireland (40,300) is listed beside it and, chosen, is no minor place", () => {
    const r = lookup("Waterford")!;
    expect(r.chosen.uk).toBe(true);
    const ireland = r.others.find((p) => p.country === "Ireland");
    expect(ireland).toMatchObject({ kind: "city" });
    expect(isMinorPlace(ireland!)).toBe(false);
  });

  it("Kilkenny is Kilkenny, Ireland (27,184), over the hamlets in Gloucestershire and Somerset", () => {
    const r = lookup("Kilkenny")!;
    expect(r.chosen).toMatchObject({ kind: "city", uk: false, country: "Ireland", population: 27_184 });
    expect(r.others.map((p) => p.county)).toEqual(["Gloucestershire", "Somerset"]);
    expect(r.line).toBe("Kilkenny, Ireland");
  });

  it("no alt_name hit: Bellisk, County Antrim is not another Waterford", () => {
    expect(lookup("Waterford")!.others.map((p) => p.name)).not.toContain("Bellisk");
  });

  it("Paul is still Paul, Cornwall, over Paul, Idaho", () => {
    const ranked = rankPlaces("paul", [...STORED_UK.paul!, ...STORED_WORLD.paul!]);
    expect(ranked[0]).toMatchObject({ uk: true });
    expect(ranked[0]!.county).toBe("Cornwall");
  });
});

describe("§2.1 (6) Other places called …: a town abroad needs more people than the chosen place", () => {
  it("Hayes lists the other Hayes in London, never a town in Jamaica with no population", () => {
    const ranked = rankPlaces("hayes", [...STORED_UK.hayes!, ...STORED_WORLD.hayes!].filter((p) => placeNamedBy(p, ["hayes"])));
    const others = otherPlaces(ranked[0]!, ranked);
    expect(others.every((p) => p.uk)).toBe(true);
    expect(others.length).toBeGreaterThan(0);
  });

  it("St Albans lists no American town smaller than it", () => {
    expect(lookup("Saint Albans")!.others.filter((p) => !p.uk)).toEqual([]);
  });
});
