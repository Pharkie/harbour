import { describe, expect, it } from "vitest";

import type { PlaceCandidate } from "../../src/lib/directory-search.js";
import { placeSuggestions, therapistSuggestions, topicSuggestions, trimSuggestions } from "../../src/services/directory-suggest.js";

// Find a Therapist's suggestions while typing (docs/find-a-therapist-spec.md,
// 1.5). The listbox and the endpoint run in tests/e2e/find-a-therapist-outage.spec.ts.

const uk = (name: string, kind: PlaceCandidate["kind"], county?: string, population?: number): PlaceCandidate => ({
  name,
  kind,
  uk: true,
  country: "United Kingdom",
  centre: { lat: 52, lng: -1 },
  ...(county ? { county } : {}),
  ...(population ? { population } : {}),
});

const person = (first: string, last: string, words = "") => ({ name: `${first} ${last}`, first, last, text: { words: `${first} ${last} ${words}` } });

describe("Places", () => {
  it("none at all when postcodes.io gave no answer", () => {
    expect(placeSuggestions("Gri", null, [])).toBeNull();
  });

  it("Rich: the borough first, ahead of the town in Yorkshire; the borough's own suburb is not a second row", () => {
    const rows = placeSuggestions("Rich", [uk("Richmond", "suburb", "Greater London"), uk("Richmond", "town", "North Yorkshire", 8400)], [])!;
    expect(rows.map((r) => r.label)).toEqual(["Richmond upon Thames", "Richmond, North Yorkshire"]);
    expect(rows[0]).toMatchObject({ q: "Richmond upon Thames", typedAt: 0, typedLen: 4 });
    expect(rows[0]!.place).toBeUndefined();
  });

  it("Den: no place abroad, countries included; Denton is offered, Denmark is not", () => {
    const rows = placeSuggestions("Den", [uk("Denton", "town", "Tameside", 36_000)], [])!;
    expect(rows.map((r) => r.label)).toEqual(["Denbighshire", "Denton, Tameside"]);
    expect(placeSuggestions("Fra", [], [])!).toEqual([]);
    expect(placeSuggestions("United K", [], [])!.map((r) => r.label)).toEqual(["United Kingdom"]);
  });

  it("a place named exactly by the words comes first, as Enter would choose it", () => {
    const rows = placeSuggestions("Cambridge", [uk("Cambridge", "city", "Cambridgeshire", 145_000)], [])!;
    expect(rows[0]!.q).toBe("Cambridge");
    expect(rows.map((r) => r.label)).toContain("Cambridgeshire");
  });

  it("places of one name carry their county; the second opens that place", () => {
    const rows = placeSuggestions("Denton", [uk("Denton", "town", "Tameside", 36_000), uk("Denton", "village", "Kent", 800)], [])!;
    expect(rows.map((r) => r.label)).toEqual(["Denton, Tameside", "Denton, Kent"]);
    expect(rows[0]!.place).toBeUndefined();
    expect(rows[1]!.place).toMatch(/denton-kent/);
  });

  it("a postcode typed lists postcodes first", () => {
    const rows = placeSuggestions("SW1A 2", [], ["SW1A 2AA", "SW1A 2AK"])!;
    expect(rows.map((r) => r.q)).toEqual(["SW1A 2AA", "SW1A 2AK"]);
  });
});

describe("Therapists and Topics", () => {
  const people = [person("Gwen", "Griffin"), person("Alan", "Knowles", "grief and loss"), person("Anna", "Knowles")];

  it("names the words begin, every word but the last whole", () => {
    expect(therapistSuggestions("Gri", people).map((r) => r.label)).toEqual(["Gwen Griffin"]);
    expect(therapistSuggestions("Kn", people).map((r) => r.label)).toEqual(["Alan Knowles", "Anna Knowles"]);
    expect(therapistSuggestions("Anna Kn", people).map((r) => r.label)).toEqual(["Anna Knowles"]);
    expect(therapistSuggestions("nowles", people)).toEqual([]);
  });

  it("a topic somebody listed matches, never one nobody does", () => {
    expect(topicSuggestions("gri", people).map((r) => r.q)).toEqual(["grief"]);
    expect(topicSuggestions("neuro", people)).toEqual([]);
  });
});

describe("trimSuggestions", () => {
  const rows = (n: number, p: string) => Array.from({ length: n }, (_, i) => ({ label: `${p}${i}`, typedAt: 0, typedLen: 0, q: `${p}${i}` }));

  it("at most 8, each group keeping a row; a short group's room goes to the others", () => {
    const t = trimSuggestions({ places: rows(6, "p"), therapists: rows(6, "t"), topics: rows(1, "x") }, 8);
    expect(t.places!.length + t.therapists.length + t.topics.length).toBe(8);
    expect(t.topics).toHaveLength(1);
    expect(t.places!.length).toBeGreaterThanOrEqual(3);
    const only = trimSuggestions({ places: rows(10, "p"), therapists: [], topics: [] }, 8);
    expect(only.places).toHaveLength(8);
  });

  it("5 on a phone", () => {
    const t = trimSuggestions({ places: rows(4, "p"), therapists: rows(3, "t"), topics: rows(2, "x") }, 5);
    expect(t.places!.length + t.therapists.length + t.topics.length).toBe(5);
    expect(t.topics.length).toBeGreaterThan(0);
  });

  it("no Places group stays none", () => {
    expect(trimSuggestions({ places: null, therapists: rows(2, "t"), topics: [] }, 8).places).toBeNull();
  });
});
