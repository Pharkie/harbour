import { describe, expect, it } from "vitest";
import { reg } from "./_registers";
import { membershipsShown } from "../../src/lib/member-options.js";

import * as rules from "../../src/lib/directory-search.js";
import { facetDirectory, type DirectoryEntry } from "../../src/services/directory.js";

// Find a Therapist's pure rules, from docs/find-a-therapist-spec.md (Alan
// approved it on Wed 4 Nov 2026). Each describe names its section. These pin
// what an e2e would be slow to: reading the words (1.1), what a search is taken
// to mean (1.2), what text matches (1.3), the count line in every form (1.4),
// "Did you mean" (1.6), the one place ranking (2.1), "inside" (2.2), the reach
// (2.3), the widen link (2.6) and the rail's numbers (4.2, 4.3).
//
// The functions are the contract the build implements in
// src/lib/directory-search.ts (client-safe: the suggestions share the ranking).
// They are read through the namespace so each test fails on its own when one
// is missing.

type R = Record<string, (...a: never[]) => unknown>;
const fn = <T extends (...a: never[]) => unknown>(name: string): T => {
  const f = (rules as unknown as R)[name];
  if (typeof f !== "function") throw new Error(`src/lib/directory-search.ts exports no ${name}() (docs/find-a-therapist-spec.md)`);
  return f as T;
};

const searchWords = (q: string) => fn<(q: string) => string[]>("searchWords")(q);
const tooShortToSearch = (q: string) => fn<(q: string) => boolean>("tooShortToSearch")(q);
const postcodeInQuery = (q: string) => fn<(q: string) => { postcode: string; rest: string[] } | null>("postcodeInQuery")(q);
const matchesText = (haystack: string, q: string) => fn<(h: string, q: string) => boolean>("matchesText")(haystack, q);
const didYouMean = (typed: string, candidates: string[]) => fn<(t: string, c: string[]) => string | null>("didYouMean")(typed, candidates);

type Kind = "country" | "nation" | "county" | "capital" | "city" | "council" | "town" | "suburb" | "village" | "hamlet" | "island" | "locality";
type Candidate = {
  name: string;
  english?: string;
  kind: Kind;
  uk: boolean;
  population?: number;
  county?: string;
  country: string;
  centre: { lat: number; lng: number };
  shape?: { type: "Polygon"; coordinates: [number, number][][] };
};
const rankPlaces = (typed: string, c: Candidate[]) => fn<(t: string, c: Candidate[]) => Candidate[]>("rankPlaces")(typed, c);
const placeLineName = (chosen: Candidate, all: Candidate[]) => fn<(c: Candidate, a: Candidate[]) => string>("placeLineName")(chosen, all);
const placeNamedBy = (p: Candidate, words: string[]) => fn<(p: Candidate, w: string[]) => boolean>("placeNamedBy")(p, words);
const insideShape = (pt: { lat: number; lng: number }, shape: unknown) => fn<(p: { lat: number; lng: number }, s: unknown) => boolean>("insideShape")(pt, shape);
type Reach = { miles: number | null; count: number; capped: boolean; beyondCap: boolean };
const placeReach = (d: number[]) => fn<(d: number[]) => Reach>("placeReach")(d);
const widenMiles = (reach: number, d: number[]) => fn<(r: number, d: number[]) => number | null>("widenMiles")(reach, d);

type Facts = {
  postcode: boolean;
  fullName: boolean;
  place: "major" | "minor" | null;
  placeIsWholeQuery: boolean;
  otherWordsMatchSomeone: boolean;
  singleName: boolean;
  textMatches: boolean;
};
type Reading = "postcode" | "name" | "place" | "placeAndTopic" | "text" | "minorPlace" | "nothing";
const chooseReading = (f: Partial<Facts>) =>
  fn<(f: Facts) => Reading>("chooseReading")({
    postcode: false,
    fullName: false,
    place: null,
    placeIsWholeQuery: true,
    otherWordsMatchSomeone: false,
    singleName: false,
    textMatches: false,
    ...f,
  });

// The count line's input: the shape `directoryCountLine` takes from here on.
type LineInput = {
  kind: "none" | "name" | "text" | "point" | "place" | "area" | "tooShort" | "placeDown" | "postcodeDown" | "postcodeUnknown";
  total: number;
  label?: string;
  /** A place with a boundary: a town, city, borough or city abroad ("settlement"), or a county, nation or country ("region"). Absent: no boundary, a postcode, your location. */
  boundary?: "settlement" | "region";
  inside?: number;
  /** The reach: the 10th-nearest's distance rounded up to the mile (2.3). */
  reachMiles?: number;
  nearestMiles?: number;
  /** The 150-mile cap left fewer than 10. */
  capped?: boolean;
  beyondCap?: boolean;
  capMiles?: number;
  nearestPlaces?: string[];
  /** A place plus topic words: the words, as typed. */
  topic?: string;
  /** Ticks emptied the list: how many it held before them. */
  filtered?: boolean;
  unfilteredTotal?: number;
};
const line = (c: LineInput) => (rules.directoryCountLine as unknown as (c: LineInput) => string)(c);

const C = (name: string, kind: Kind, uk: boolean, over: Partial<Candidate> = {}): Candidate => ({
  name,
  kind,
  uk,
  country: uk ? "United Kingdom" : "Abroad",
  centre: { lat: 0, lng: 0 },
  ...over,
});

// ── 1.1 Reading the words ────────────────────────────────────────────────────

describe("§1.1 reading the words", () => {
  it("drops titles: Dr, Mr, Mrs, Ms, Miss, Mx, Prof, Professor, Revd", () => {
    expect(searchWords("Dr Alan Knowles")).toEqual(["alan", "knowles"]);
    for (const t of ["Mr", "Mrs", "Ms", "Miss", "Mx", "Prof", "Professor", "Revd", "dr."]) expect(searchWords(`${t} Knowles`), t).toEqual(["knowles"]);
  });

  it("splits on anything not a letter or digit: quotes, commas, & and full stops", () => {
    expect(searchWords("grief, loss & “anxiety”.")).toEqual(["grief", "loss", "anxiety"]);
  });

  it("drops one-letter words", () => {
    expect(searchWords("a couples N")).toEqual(["couples"]);
  });

  it("a query made only of one-letter words is too short to search; an empty one is not", () => {
    expect(tooShortToSearch("N")).toBe(true);
    expect(tooShortToSearch("a")).toBe(true);
    expect(tooShortToSearch("a b")).toBe(true);
    expect(tooShortToSearch("")).toBe(false);
    expect(tooShortToSearch("N5")).toBe(false);
  });

  it("cuts the query at 100 characters", () => {
    const q = `anxiety ${"x".repeat(95)} grief`;
    expect(searchWords(q)).not.toContain("grief");
    expect(searchWords(q)[0]).toBe("anxiety");
  });

  it("folds accents: Aine is Áine", () => {
    expect(searchWords("Áine")).toEqual(searchWords("Aine"));
  });
});

describe("§1.1 a UK postcode anywhere in the query", () => {
  it("a full postcode, any spacing or case", () => {
    for (const q of ["SW1A 2AA", "SW1A2AA", "sw1a 2aa", " sw1a2aa "]) expect(postcodeInQuery(q)?.postcode, q).toBe("SW1A 2AA");
    expect(postcodeInQuery("ec1a1bb")?.postcode).toBe("EC1A 1BB");
  });

  it("a district, and a sector read as its district", () => {
    expect(postcodeInQuery("n5")?.postcode).toBe("N5");
    expect(postcodeInQuery("N5 2")?.postcode).toBe("N5");
    expect(postcodeInQuery("W1")?.postcode).toBe("W1");
  });

  it("anywhere in the query, the other words kept to filter as text", () => {
    expect(postcodeInQuery("London N5")?.postcode).toBe("N5");
    expect(postcodeInQuery("grief N5")).toEqual({ postcode: "N5", rest: ["grief"] });
  });

  it("two letters alone, and another country's postcode, are text", () => {
    expect(postcodeInQuery("SW")).toBeNull();
    expect(postcodeInQuery("75012")).toBeNull();
    expect(postcodeInQuery("Paris 75012")).toBeNull();
  });
});

// ── 1.2 What a typed search is taken to mean ─────────────────────────────────

describe("§1.2 the reading order, stopping at the first that fits", () => {
  it("1. a UK postcode anywhere wins over everything", () => {
    expect(chooseReading({ postcode: true, fullName: true, place: "major", textMatches: true })).toBe("postcode");
  });

  it("2. a listed therapist's full name is never a place", () => {
    expect(chooseReading({ fullName: true, place: "major" })).toBe("name");
  });

  it("3. a place, even when its name is in somebody's text (London)", () => {
    expect(chooseReading({ place: "major", textMatches: true })).toBe("place");
  });

  it("4. a place plus topic words that match somebody somewhere", () => {
    expect(chooseReading({ place: "major", placeIsWholeQuery: false, otherWordsMatchSomeone: true })).toBe("placeAndTopic");
  });

  it("a place plus words that match nobody anywhere: the whole query is text", () => {
    expect(chooseReading({ place: "major", placeIsWholeQuery: false, otherWordsMatchSomeone: false })).toBe("text");
  });

  it("a surname that is also a UK place: the place wins (Hayes)", () => {
    expect(chooseReading({ place: "major", singleName: true })).toBe("place");
  });

  it("5. a single whole first or last name, when it is no place (Alan) or only a minor one (Knowles, Aine)", () => {
    expect(chooseReading({ singleName: true })).toBe("name");
    expect(chooseReading({ singleName: true, place: "minor", textMatches: true })).toBe("name");
  });

  it("6. text that matches somebody", () => {
    expect(chooseReading({ textMatches: true })).toBe("text");
    expect(chooseReading({ textMatches: true, place: "minor" })).toBe("text");
  });

  it("7. a minor UK place only when no text matched", () => {
    expect(chooseReading({ place: "minor" })).toBe("minorPlace");
  });

  it("8. nothing fits", () => {
    expect(chooseReading({})).toBe("nothing");
  });
});

// ── 1.3 What text matches ────────────────────────────────────────────────────

describe("§1.3 word starts", () => {
  it("a word matches where a word begins: sex finds sexual, never Middlesex or Essex", () => {
    expect(matchesText("Couples therapy, sexual orientation", "sex")).toBe(true);
    expect(matchesText("I trained at Middlesex University", "sex")).toBe(false);
    expect(matchesText("Online across Essex", "sex")).toBe(false);
  });

  it("every word must match, in any order, in any field", () => {
    expect(matchesText("Sex addiction and compulsive behaviour", "addiction sex")).toBe(true);
    expect(matchesText("Sex addiction and compulsive behaviour", "sex grief")).toBe(false);
  });

  it("accents never matter, either way", () => {
    expect(matchesText("Áine Fennick-Brookes", "Aine")).toBe(true);
    expect(matchesText("Aine Fennick-Brookes", "Áine")).toBe(true);
  });

  it("a hyphenated or apostrophised name matches whole and by its parts", () => {
    for (const q of ["Bertrand-Delfau", "Bertrand", "Delfau"]) expect(matchesText("Benoit Bertrand-Delfau", q), q).toBe(true);
    for (const q of ["O'Hara", "OHara"]) expect(matchesText("Patrick O'Hara", q), q).toBe(true);
  });

  it("one-letter words are dropped, so they never fail a match", () => {
    expect(matchesText("Couples and families", "a couples")).toBe(true);
  });
});

describe("§1.3 plurals (ruled)", () => {
  it("a word of four or more letters ending in s also matches without it", () => {
    expect(matchesText("Disordered eating", "disorders")).toBe(true);
    expect(matchesText("Couple counselling", "couples")).toBe(true);
    expect(matchesText("A cat person", "cats")).toBe(true);
  });

  it("never after ss, us or is: loss, stress, Davis, status stay as typed", () => {
    expect(matchesText("Moved to Los Angeles", "loss")).toBe(false);
    expect(matchesText("I lost my way", "loss")).toBe(false);
    expect(matchesText("Stresses of work", "stress")).toBe(true);
    expect(matchesText("A stretch", "stress")).toBe(false);
    expect(matchesText("David Lomax", "Davis")).toBe(false);
    expect(matchesText("A statue", "status")).toBe(false);
  });

  it("not under four letters: ads stays ads", () => {
    expect(matchesText("Adults only", "ads")).toBe(false);
  });
});

describe("§1.3 other words: the word list, both ways, phrases in order", () => {
  it("starts with the two lines the committee gave", () => {
    const list = (rules as unknown as { DIRECTORY_WORD_LIST?: string[][] }).DIRECTORY_WORD_LIST;
    expect(list?.slice(0, 2)).toEqual([
      ["sexuality", "sexual orientation", "LGBT"],
      ["grief", "bereavement"],
    ]);
  });

  it("typing any of a line finds any of it", () => {
    expect(matchesText("I work with LGBT clients", "sexuality")).toBe(true);
    expect(matchesText("Questions of sexuality", "LGBT")).toBe(true);
    expect(matchesText("Sexual orientation and identity", "LGBT")).toBe(true);
    expect(matchesText("LGBT adults", "sexual orientation")).toBe(true);
    expect(matchesText("Bereavement counselling", "grief")).toBe(true);
    expect(matchesText("Grief after a death", "bereavement")).toBe(true);
  });

  it("a several-word entry is a phrase: its words next to each other, in that order", () => {
    expect(matchesText("Orientation, sexual health", "LGBT")).toBe(false);
    expect(matchesText("Sexual health; orientation week", "sexuality")).toBe(false);
  });

  it("couples = relationships is not on the list", () => {
    expect(matchesText("Relationships and family life", "couples")).toBe(false);
  });
});

// ── 1.6 Did you mean ─────────────────────────────────────────────────────────

describe("§1.6 Did you mean (ruled)", () => {
  const NAMES = ["Alan Knowles", "Helen Hayward", "Hester Hayes"];

  it("two letters different for 7 or more", () => {
    expect(didYouMean("Alan Knowels", NAMES)).toBe("Alan Knowles");
    expect(didYouMean("Berevment", ["bereavement"])).toBe("bereavement");
  });

  it("one letter different for 4 to 6, never two", () => {
    expect(didYouMean("Grif", ["grief"])).toBe("grief");
    expect(didYouMean("Hayez", ["Hayes"])).toBe("Hayes");
    expect(didYouMean("Haeyz", ["Hayes"])).toBeNull();
  });

  it("never for words under 4", () => {
    expect(didYouMean("Grf", ["grief"])).toBeNull();
    expect(didYouMean("lgb", ["lgbt"])).toBeNull();
  });

  it("not past the allowance: three letters out at 7 or more is no near miss", () => {
    expect(didYouMean("Adem Knuwels", NAMES)).toBeNull();
  });

  it("ignores case and accents", () => {
    expect(didYouMean("aine fenick-brookes", ["Áine Fennick-Brookes"])).toBe("Áine Fennick-Brookes");
  });
});

// ── 1.4 The count line, every form ───────────────────────────────────────────

describe("§1.4 the count line, every form in the table", () => {
  it("nothing typed", () => {
    expect(line({ kind: "none", total: 194 })).toBe("194 therapists");
    expect(line({ kind: "none", total: 1 })).toBe("1 therapist");
  });

  it("a name", () => {
    expect(line({ kind: "name", total: 1, label: "Alan Knowles" })).toBe("1 therapist named “Alan Knowles”");
  });

  it("a topic", () => {
    expect(line({ kind: "text", total: 5, label: "sex" })).toBe("5 therapists match “sex”");
    expect(line({ kind: "text", total: 1, label: "CBT" })).toBe("1 therapist matches “CBT”");
  });

  it("a postcode, your location, or a place with no boundary, reaching 25 miles or less: near", () => {
    expect(line({ kind: "point", total: 17, label: "SW1A 2AA", reachMiles: 2, nearestMiles: 0.3 })).toBe("17 therapists near SW1A 2AA");
    expect(line({ kind: "point", total: 17, label: "your location", reachMiles: 2, nearestMiles: 0.3 })).toBe("17 therapists near your location");
    expect(line({ kind: "place", total: 20, label: "Highbury", reachMiles: 2, nearestMiles: 0.6 })).toBe("20 therapists near Highbury");
  });

  it("the same, reaching beyond 25 miles with someone within 25", () => {
    expect(line({ kind: "place", total: 10, label: "Brighton", reachMiles: 34, nearestMiles: 0.5 })).toBe("10 therapists within 34 miles of Brighton");
  });

  it("a place with a boundary, 10 or more inside", () => {
    expect(line({ kind: "place", boundary: "settlement", total: 93, inside: 93, label: "London" })).toBe("93 therapists in London");
    expect(line({ kind: "place", boundary: "region", total: 64, inside: 64, label: "Middlesex" })).toBe("64 therapists in Middlesex");
  });

  it("a town, city or borough, 1 to 9 inside, more within 150 miles", () => {
    expect(line({ kind: "place", boundary: "settlement", total: 19, inside: 4, reachMiles: 3, nearestMiles: 0.7, label: "Hackney" })).toBe(
      "4 therapists in Hackney and 15 more within 3 miles",
    );
  });

  it("a county, nation or country, 1 to 9 inside, more within 150 miles", () => {
    expect(line({ kind: "place", boundary: "region", total: 12, inside: 2, label: "Kent" })).toBe("2 therapists in Kent. Showing the 10 nearest outside it.");
    expect(line({ kind: "place", boundary: "region", total: 10, inside: 3, label: "Wales" })).toBe("3 therapists in Wales. Showing the 7 nearest outside it.");
  });

  it("any boundary place, 1 to 9 inside, nobody else within 150 miles", () => {
    expect(line({ kind: "place", boundary: "region", total: 3, inside: 3, capped: true, label: "Scotland" })).toBe("3 therapists in Scotland. Nobody else within 150 miles.");
    expect(line({ kind: "place", boundary: "settlement", total: 1, inside: 1, capped: true, label: "New York" })).toBe("1 therapist in New York. Nobody else within 150 miles.");
  });

  it("a place with a boundary, nobody inside, someone within 25 miles", () => {
    expect(line({ kind: "place", boundary: "settlement", total: 13, inside: 0, reachMiles: 13, nearestMiles: 4.5, label: "Watford" })).toBe(
      "No therapists listed in Watford. 13 therapists within 13 miles",
    );
  });

  it("a county, nation or country, nobody inside, someone within 150", () => {
    expect(line({ kind: "place", boundary: "region", total: 10, inside: 0, nearestMiles: 40, label: "Yorkshire" })).toBe(
      "No therapists listed in Yorkshire. Showing the 10 nearest outside it.",
    );
    expect(line({ kind: "place", boundary: "region", total: 1, inside: 0, capped: true, nearestMiles: 90, label: "Northern Ireland" })).toBe(
      "No therapists listed in Northern Ireland. Showing the 1 within 150 miles.",
    );
  });

  it("any place, nobody inside and nobody within 25 miles", () => {
    expect(line({ kind: "place", boundary: "settlement", total: 11, inside: 0, reachMiles: 43, nearestMiles: 26.4, label: "Cambridge" })).toBe(
      "No therapists listed near Cambridge. 11 therapists within 43 miles",
    );
    expect(line({ kind: "place", total: 10, reachMiles: 116, nearestMiles: 39.7, label: "Denton, Greater Manchester" })).toBe(
      "No therapists listed near Denton, Greater Manchester. 10 therapists within 116 miles",
    );
  });

  it("the 150-mile cap leaves fewer than 10", () => {
    expect(line({ kind: "place", boundary: "settlement", total: 1, inside: 0, capped: true, reachMiles: 137, nearestMiles: 136, label: "Lisbon" })).toBe(
      "No therapists listed near Lisbon. 1 therapist within 137 miles",
    );
    expect(line({ kind: "place", boundary: "settlement", total: 1, inside: 0, capped: true, reachMiles: 5, nearestMiles: 4.2, label: "Paris" })).toBe("1 therapist near Paris");
    expect(line({ kind: "place", total: 3, capped: true, reachMiles: 123, nearestMiles: 9.5, label: "Hamilton" })).toBe("3 therapists within 123 miles of Hamilton");
  });

  it("nobody within 150 miles: the nearest 3, and where they are", () => {
    expect(line({ kind: "place", total: 3, beyondCap: true, capMiles: 150, label: "Reykjavik", nearestPlaces: ["Thurso", "Glasgow", "Edinburgh"] })).toBe(
      "No therapists within 150 miles of Reykjavik. The nearest are in Thurso, Glasgow and Edinburgh.",
    );
  });

  it("a place plus topic", () => {
    expect(line({ kind: "place", boundary: "settlement", total: 3, inside: 3, topic: "anxiety", label: "London" })).toBe("3 therapists match “anxiety” in London");
  });

  it("a place plus topic, nobody in the place", () => {
    expect(line({ kind: "place", total: 0, topic: "couples", label: "Brighton" }).startsWith("No therapists near Brighton match “couples”.")).toBe(true);
  });

  it("a map area", () => {
    expect(line({ kind: "area", total: 44 })).toBe("44 therapists in this area");
    expect(line({ kind: "area", total: 0 })).toBe("No therapists in this area");
    expect(line({ kind: "area", total: 0, filtered: true })).toBe("No therapists in this area match these filters");
  });

  it("place search not answering", () => {
    expect(line({ kind: "placeDown", total: 0, label: "Denton" })).toBe("Place search isn't working just now. Showing therapists whose details match “Denton”.");
  });

  it("postcode lookup not answering, never blaming the visitor", () => {
    expect(line({ kind: "postcodeDown", total: 194, label: "SW1A 2AA" })).toBe("We couldn't look up postcodes just now.");
  });

  it("a postcode not found (section 6)", () => {
    expect(line({ kind: "postcodeUnknown", total: 0, label: "ZZ99 9ZZ" })).toBe("We couldn't find the postcode ZZ99 9ZZ. Check it and try again.");
  });

  it("only one-letter words", () => {
    expect(line({ kind: "tooShort", total: 194, label: "N" })).toBe("“N” is too short to search");
  });

  it("ticks empty the list (section 6)", () => {
    expect(
      line({ kind: "place", boundary: "settlement", total: 0, filtered: true, unfilteredTotal: 11, inside: 0, reachMiles: 43, nearestMiles: 26.4, label: "Cambridge" }),
    ).toBe("None of the 11 therapists within 43 miles of Cambridge match these filters");
  });

  it("a name or topic that finds nobody; nobody listed", () => {
    expect(line({ kind: "text", total: 0, label: "Brimingham" })).toBe("No therapists match “Brimingham”");
    expect(line({ kind: "name", total: 0, label: "Alan Knowels" })).toBe("No therapists match “Alan Knowels”");
    expect(line({ kind: "none", total: 0 })).toBe("No therapists are listed just now");
  });
});

// ── 2.1 One ranking for a place name, UK and abroad ──────────────────────────

describe("§2.1 the place ranking: UK against abroad first, then kind, then population", () => {
  const first = (typed: string, c: Candidate[]) => rankPlaces(typed, c)[0];

  it("Boston is Boston, Lincolnshire: a city abroad beats only a UK village or hamlet", () => {
    expect(first("Boston", [C("Boston", "city", false, { population: 650_000 }), C("Boston", "town", true, { county: "Lincolnshire", population: 45_000 })])?.county).toBe("Lincolnshire");
  });

  it("Perth is Perth, Scotland", () => {
    expect(first("Perth", [C("Perth", "city", false, { population: 2_100_000 }), C("Perth", "city", true, { county: "Scotland" })])?.uk).toBe(true);
  });

  it("Paris is Paris, France, and New York is New York: a capital or city abroad beats a UK village or hamlet", () => {
    expect(first("Paris", [C("Paris", "hamlet", true), C("Paris", "capital", false, { country: "France" })])?.country).toBe("France");
    expect(first("New York", [C("New York", "village", true, { county: "Lincolnshire" }), C("New York", "city", false, { country: "United States" })])?.country).toBe("United States");
  });

  it("Paul is Paul, Cornwall: a city abroad under 10,000 people weighs as a town against the UK, so the UK village wins", () => {
    const paul = rankPlaces("Paul", [
      C("Paul", "village", true, { county: "Cornwall" }),
      C("Paul", "county", false, { country: "Cape Verde" }),
      C("Paul", "city", false, { country: "United States", county: "Minidoka County", population: 1_195 }),
      C("Paul", "town", false, { country: "Portugal", population: 1_363 }),
    ]);
    expect(paul[0]?.county).toBe("Cornwall");
    // It keeps its own kind: weighed as a town against the UK, never a minor place.
    expect(paul.find((p) => p.country === "United States")?.kind).toBe("city");
    expect(first("Athens", [C("Athens", "village", true), C("Athens", "city", false, { country: "United States", population: 115_452 })])?.uk).toBe(false);
    expect(first("Paul", [C("Paul", "village", true), C("Paul", "city", false, { country: "United States" })])?.uk).toBe(false);
  });

  it("only a country abroad beats a UK town or bigger: Ireland is the country, never the hamlet in Bedfordshire", () => {
    expect(first("Ireland", [C("Ireland", "hamlet", true, { county: "Bedfordshire" }), C("Ireland", "country", false)])?.kind).toBe("country");
  });

  it("Kingston is Kingston upon Thames: a word is also the first of a UK 'X upon Y'", () => {
    const r = first("Kingston", [
      C("Kingston", "capital", false, { country: "Jamaica" }),
      C("Kingston", "village", true, { county: "Dorset" }),
      C("Kingston upon Thames", "council", true),
      C("Kingston Bagpuize", "village", true),
    ]);
    expect(r?.name).toBe("Kingston upon Thames");
  });

  it("Chelsea is Chelsea, London: a suburb beats a city abroad", () => {
    expect(first("Chelsea", [C("Chelsea", "city", false, { country: "United States" }), C("Chelsea", "suburb", true, { county: "Kensington and Chelsea" })])?.uk).toBe(true);
  });

  it("Washington, Wellington, Hamilton: the UK town over the capital abroad", () => {
    expect(first("Washington", [C("Washington", "capital", false), C("Washington", "village", true, { county: "West Sussex" }), C("Washington", "town", true, { county: "Tyne and Wear" })])?.county).toBe(
      "Tyne and Wear",
    );
    expect(first("Wellington", [C("Wellington", "capital", false), C("Wellington", "suburb", true, { county: "Telford and Wrekin", population: 25_554 }), C("Wellington", "town", true, { county: "Somerset", population: 14_549 })])?.county).toBe(
      "Somerset",
    );
    expect(first("Hamilton", [C("Hamilton", "capital", false, { country: "Bermuda" }), C("Hamilton", "city", false, { country: "Canada" }), C("Hamilton", "town", true, { county: "South Lanarkshire" })])?.county).toBe(
      "South Lanarkshire",
    );
  });

  it("Richmond is the London Borough of Richmond upon Thames: a council area beats a town", () => {
    expect(first("Richmond", [C("Richmond", "city", false), C("Richmond", "town", true, { county: "North Yorkshire" }), C("Richmond upon Thames", "council", true)])?.name).toBe("Richmond upon Thames");
  });

  it("then kind: Denton is Denton, Greater Manchester, the only town of the name; Newport is the city", () => {
    expect(first("Denton", [C("Denton", "city", false), C("Denton", "village", true, { county: "Kent" }), C("Denton", "town", true, { county: "Greater Manchester" }), C("Denton", "village", true, { county: "Norfolk" })])?.county).toBe(
      "Greater Manchester",
    );
    expect(first("Newport", [C("Newport", "town", true, { county: "Isle of Wight", population: 25_000 }), C("Newport", "city", true, { county: "Wales" }), C("Newport", "town", true, { county: "Shropshire" })])?.county).toBe(
      "Wales",
    );
  });

  it("population only between two of one kind: Hayes, Hillingdon over Hayes, Bromley", () => {
    const r = rankPlaces("Hayes", [C("Hayes", "suburb", true, { county: "Bromley", population: 15_000 }), C("Hayes", "suburb", true, { county: "Hillingdon", population: 83_500 })]);
    expect(r.map((p) => p.county)).toEqual(["Hillingdon", "Bromley"]);
  });

  it("then the geocoder's order", () => {
    const r = rankPlaces("Preston", [C("Preston", "village", true, { county: "Dorset" }), C("Preston", "village", true, { county: "Kent" })]);
    expect(r.map((p) => p.county)).toEqual(["Dorset", "Kent"]);
  });

  it("a settlement inside a council area of the same name is one answer, with the area's boundary (Watford)", () => {
    const area = { type: "Polygon" as const, coordinates: [[[-0.44, 51.69], [-0.36, 51.69], [-0.36, 51.63], [-0.44, 51.63], [-0.44, 51.69]]] as [number, number][][] };
    const r = rankPlaces("Watford", [C("Watford", "town", true, { centre: { lat: 51.655, lng: -0.396 } }), C("Watford", "council", true, { centre: { lat: 51.656, lng: -0.39 }, shape: area })]);
    expect(r).toHaveLength(1);
    expect(r[0]?.shape).toEqual(area);
  });
});

// The beta's own answers (fat-places-1107, 7 Nov 2026): what the geocoder
// really gives, where the drawn fixtures had flattered the ranking.
describe("§2.1 the ranking on the geocoder's real answers", () => {
  const sq = (lng: number, lat: number, d: number) => ({ type: "Polygon" as const, coordinates: [[[lng - d, lat - d], [lng + d, lat - d], [lng + d, lat + d], [lng - d, lat + d], [lng - d, lat - d]]] as [number, number][][] });
  const at = (lat: number, lng: number) => ({ centre: { lat, lng } });

  it("only answers named by the words count: \"sex\" is no place, Kingston upon Thames is a Kingston, Denton Manchester is Denton", () => {
    expect(placeNamedBy(C("Selangor", "county", false, { country: "Malaysia" }), ["sex"])).toBe(false);
    expect(placeNamedBy(C("Lübeck", "city", false, { country: "Germany" }), ["sex"])).toBe(false);
    expect(placeNamedBy(C("Royal Borough of Kingston upon Thames", "council", true, { english: "Kingston upon Thames" }), ["kingston"])).toBe(true);
    expect(placeNamedBy(C("Kingston on Spey", "village", true), ["kingston"])).toBe(true);
    expect(placeNamedBy(C("Town of Boston", "village", false), ["boston"])).toBe(false);
    expect(placeNamedBy(C("Denton", "town", true, { county: "Greater Manchester" }), ["denton", "manchester"])).toBe(true);
    expect(placeNamedBy(C("Denton", "village", true, { county: "Kent" }), ["denton", "manchester"])).toBe(false);
    expect(placeNamedBy(C("Lübeck", "city", false), ["lubeck"])).toBe(true);
    expect(placeNamedBy(C("Greater London", "city", true, { english: "London" }), ["londn"])).toBe(false);
    expect(fn<(p: Candidate, w: string[], n: boolean) => boolean>("placeNamedBy")(C("Greater London", "city", true, { english: "London" }), ["londn"], true)).toBe(true);
    expect(fn<(p: Candidate, w: string[], n: boolean) => boolean>("placeNamedBy")(C("Birmingham", "city", true), ["brimingham"], true)).toBe(false);
    expect(placeNamedBy(C("Lewis", "island", true, { english: "Isle of Lewis" }), ["lewis"])).toBe(true);
  });

  it("Hayes is Hayes, Hillingdon: a population only one of two carries decides nothing, so the geocoder's order stands", () => {
    const r = rankPlaces("Hayes", [C("Hayes", "suburb", true, { county: "Hillingdon", ...at(51.5077, -0.4181) }), C("Hayes", "suburb", true, { county: "Bromley", population: 15_908, ...at(51.3778, 0.0102) })]);
    expect(r.map((p) => p.county)).toEqual(["Hillingdon", "Bromley"]);
  });

  it("Hackney is the borough: the suburb point inside it is one answer with the borough's boundary and centre", () => {
    const borough = C("London Borough of Hackney", "council", true, { english: "Hackney", county: "England", ...at(51.5489, -0.0477), shape: sq(-0.0477, 51.5489, 0.04) });
    const r = rankPlaces("Hackney", [C("Hackney", "suburb", true, { county: "Greater London", ...at(51.5432, -0.0494) }), borough]);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ kind: "council", centre: borough.centre, shape: borough.shape });
  });

  it("Swindon and Newport: a UK county of the name with the town or city inside it is the council area", () => {
    const area = C("Swindon", "county", true, { county: "England", ...at(51.5876, -1.7618), shape: sq(-1.7618, 51.5876, 0.1) });
    const r = rankPlaces("Swindon", [C("Swindon", "town", true, { county: "England", population: 233_410, ...at(51.5615, -1.7854) }), area, C("Swindon", "village", true, { county: "Gloucestershire", ...at(51.9246, -2.0962) })]);
    expect(r.map((p) => p.kind)).toEqual(["council", "village"]);
    expect(r[0]).toMatchObject({ shape: area.shape, centre: area.centre, population: 233_410 });
  });

  it("Kent once: the locality and the county are one place; Boston's town and city boundaries one, the city's", () => {
    const kent = rankPlaces("Kent", [C("Kent", "county", true, { ...at(51.207, 0.721), shape: sq(0.72, 51.2, 0.4) }), C("Kent", "county", true, { ...at(51.247, 0.71), shape: sq(0.71, 51.25, 0.4) })]);
    expect(kent).toHaveLength(1);
    const city = C("Boston", "city", true, { county: "Lincolnshire", ...at(52.9747, -0.0246), shape: sq(-0.0246, 52.9747, 0.05) });
    const boston = rankPlaces("Boston", [C("Boston", "town", true, { county: "Lincolnshire", ...at(52.9777, -0.0238), shape: sq(-0.0238, 52.9777, 0.02) }), city]);
    expect(boston).toHaveLength(1);
    expect(boston[0]?.centre).toEqual(city.centre);
  });

  it("Lisbon is the capital, not the bigger district; New York the city, not the state, and over the UK villages", () => {
    const sq = (lng: number, lat: number, d: number) => ({ type: "Polygon" as const, coordinates: [[[lng - d, lat - d], [lng + d, lat - d], [lng + d, lat + d], [lng - d, lat + d], [lng - d, lat - d]]] as [number, number][][] });
    const lisbon = rankPlaces("Lisbon", [C("Lisbon", "capital", false, { population: 545_923, centre: { lat: 38.7078, lng: -9.1366 }, shape: sq(-9.14, 38.72, 0.1) }), C("Lisbon", "county", false, { population: 2_275_846, centre: { lat: 38.9952, lng: -9.1436 }, shape: sq(-9.14, 38.9, 0.4) })]);
    expect(lisbon[0]).toMatchObject({ kind: "capital", population: 545_923 });
    const ny = rankPlaces("New York", [
      C("New York", "village", true, { county: "Tyne and Wear", centre: { lat: 55.03, lng: -1.49 } }),
      C("New York", "city", false, { population: 8_467_513, centre: { lat: 40.71, lng: -74.0 }, shape: sq(-74.0, 40.7, 0.2) }),
      C("New York", "county", false, { population: 20_201_249, centre: { lat: 43.16, lng: -75.84 }, shape: sq(-75.5, 42.5, 2.5) }),
    ]);
    expect(ny[0]).toMatchObject({ kind: "city", uk: false });
  });

  it("the Isle of Lewis, by its own English name, and no village in Iowa beside it", () => {
    const lewis = C("Lewis", "island", true, { county: "Western Isles", centre: { lat: 58.21, lng: -6.56 } });
    const iowa = C("Lewis", "village", false, { population: 357, centre: { lat: 41.3, lng: -95.1 } });
    const ranked = rankPlaces("Lewis", [lewis, iowa]);
    expect(placeLineName(ranked[0]!, ranked.slice(0, 1))).toBe("the Isle of Lewis");
    expect(fn<(c: Candidate, r: Candidate[]) => Candidate[]>("otherPlaces")(ranked[0]!, ranked)).toEqual([]);
  });

  it("a town or smaller abroad is a minor place: Alan (a Romanian village) and Martin (a Slovak town) stay names", () => {
    const minor = fn<(p: Candidate) => boolean>("isMinorPlace");
    expect(minor(C("Alan", "village", false))).toBe(true);
    expect(minor(C("Martin", "town", false, { population: 58_794 }))).toBe(true);
    expect(minor(C("Paris", "capital", false))).toBe(false);
    expect(minor(C("Denton", "town", true))).toBe(false);
    expect(minor(C("Knowles", "locality", true))).toBe(true);
  });

  it("Manchester: the point (historic county Lancashire) inside the city's boundary is one answer, with the boundary's area", () => {
    const r = rankPlaces("Manchester", [
      C("Manchester", "city", true, { county: "England", ...at(53.4425, -2.2325), shape: sq(-2.2325, 53.4425, 0.1) }),
      C("Manchester", "city", true, { county: "Lancashire", population: 503_100, ...at(53.4795, -2.2451) }),
    ]);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ county: "England", population: 503_100 });
    expect(placeLineName(r[0]!, r)).toBe("Manchester");
  });
});

describe("§2.1 (6) the line names the chosen place, with its county when it shares its name", () => {
  it("Denton, Greater Manchester; London alone", () => {
    const gm = C("Denton", "town", true, { county: "Greater Manchester" });
    const kent = C("Denton", "village", true, { county: "Kent" });
    expect(placeLineName(gm, [gm, kent])).toBe("Denton, Greater Manchester");
    const london = C("Greater London", "city", true, { english: "London" });
    expect(placeLineName(london, [london])).toBe("London");
  });

  it("a nation only when it tells them apart: Cambridge alone; Newport, Wales beside the Isle of Wight's; Swindon beside a Gloucestershire village", () => {
    const cambridge = C("Cambridge", "city", true, { county: "England" });
    expect(placeLineName(cambridge, [cambridge])).toBe("Cambridge");
    const newport = C("Newport", "council", true, { county: "Wales", centre: { lat: 51.57, lng: -2.98 } });
    const iow = C("Newport", "town", true, { county: "Isle of Wight", centre: { lat: 50.7, lng: -1.3 } });
    expect(placeLineName(newport, [newport, iow])).toBe("Newport, Wales");
    const swindon = C("Swindon", "council", true, { county: "England", centre: { lat: 51.59, lng: -1.76 } });
    const village = C("Swindon", "village", true, { county: "Gloucestershire", centre: { lat: 51.92, lng: -2.1 } });
    expect(placeLineName(swindon, [swindon, village])).toBe("Swindon");
    expect(placeLineName(village, [swindon, village])).toBe("Swindon, Gloucestershire");
  });

  it("Greater London reads London: Chelsea, London", () => {
    const chelsea = C("Chelsea", "suburb", true, { county: "Greater London", centre: { lat: 51.49, lng: -0.17 } });
    const al = C("Chelsea", "town", false, { county: "Shelby County", population: 14_982, centre: { lat: 33.3, lng: -86.6 } });
    expect(placeLineName(chelsea, [chelsea, al])).toBe("Chelsea, London");
  });

  it("abroad with no county, its country beside a namesake (Kilkenny, Ireland); a capital or a city of a million alone (Paris, New York)", () => {
    const kilkenny = C("Kilkenny", "city", false, { country: "Ireland", population: 27_184 });
    const glos = C("Kilkenny", "hamlet", true, { county: "Gloucestershire", centre: { lat: 51.83, lng: -1.98 } });
    expect(placeLineName(kilkenny, [kilkenny, glos])).toBe("Kilkenny, Ireland");
    expect(placeLineName(kilkenny, [kilkenny])).toBe("Kilkenny");
    const denton = C("Denton", "city", false, { country: "United States", population: 150_353 });
    const gm = C("Denton", "town", true, { county: "Greater Manchester" });
    expect(placeLineName(denton, [gm, denton])).toBe("Denton, United States");
    const venlo = C("Venlo", "city", false, { country: "the Netherlands", population: 102_000 });
    expect(placeLineName(venlo, [venlo, C("Venlo", "hamlet", true, { county: "Kent" })])).toBe("Venlo, Netherlands");
    const paris = C("Paris", "capital", false, { country: "France" });
    const yorks = C("Paris", "hamlet", true, { county: "West Yorkshire" });
    expect(placeLineName(paris, [paris, yorks])).toBe("Paris");
    const ny = C("New York", "city", false, { country: "United States", population: 8_467_513 });
    const lincs = C("New York", "village", true, { county: "Lincolnshire" });
    expect(placeLineName(ny, [ny, lincs])).toBe("New York");
  });

  it("the place's own English name, never the visitor's spelling or the local one", () => {
    const lisbon = C("Lisboa", "capital", false, { english: "Lisbon" });
    expect(placeLineName(lisbon, [lisbon])).toBe("Lisbon");
  });
});

// ── 2.2 What "inside" means ──────────────────────────────────────────────────

describe("§2.2 inside means inside the shape, never its rectangle", () => {
  // An L: the box's top-right corner is outside it.
  const L = { type: "Polygon", coordinates: [[[0, 0], [2, 0], [2, 1], [1, 1], [1, 2], [0, 2], [0, 0]]] };

  it("a point in the shape is inside", () => {
    expect(insideShape({ lat: 0.5, lng: 0.5 }, L)).toBe(true);
    expect(insideShape({ lat: 1.5, lng: 0.5 }, L)).toBe(true);
  });

  it("a point in the bounding rectangle but outside the shape is not", () => {
    expect(insideShape({ lat: 1.5, lng: 1.5 }, L)).toBe(false);
  });

  it("a multi-part shape (an island and the mainland) and a hole", () => {
    const multi = { type: "MultiPolygon", coordinates: [[[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]], [[[5, 5], [6, 5], [6, 6], [5, 6], [5, 5]]]] };
    expect(insideShape({ lat: 5.5, lng: 5.5 }, multi)).toBe(true);
    expect(insideShape({ lat: 3, lng: 3 }, multi)).toBe(false);
    const holed = { type: "Polygon", coordinates: [[[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]], [[1, 1], [3, 1], [3, 3], [1, 3], [1, 1]]] };
    expect(insideShape({ lat: 2, lng: 2 }, holed)).toBe(false);
    expect(insideShape({ lat: 0.5, lng: 0.5 }, holed)).toBe(true);
  });
});

// ── 2.3 How far a place search reaches ───────────────────────────────────────

describe("§2.3 the reach: the 10th-nearest's distance rounded up to the mile, capped at 150", () => {
  it("Cambridge: the 10th is 42.6 miles off, so everyone within 43: 11", () => {
    const d = [26.4, 34.0, 40.1, 40.1, 40.6, 41.8, 42.0, 42.2, 42.5, 42.6, 42.9, 43.4, 60];
    expect(placeReach(d)).toEqual({ miles: 43, count: 11, capped: false, beyondCap: false });
  });

  it("order does not matter; a whole number is its own mile", () => {
    const d = [13, 4.5, 7.1, 9.4, 9.5, 10, 11, 12, 12.5, 12.9, 13.0, 13.2];
    expect(placeReach(d)).toMatchObject({ miles: 13, count: 11 });
  });

  it("never under a mile", () => {
    const d = Array.from({ length: 12 }, (_, i) => 0.01 * (i + 1));
    expect(placeReach(d)).toMatchObject({ miles: 1, count: 12 });
  });

  it("fewer than 10 within 150 miles: those, out to the farthest of them", () => {
    expect(placeReach([136.04, 160, 300])).toEqual({ miles: 137, count: 1, capped: true, beyondCap: false });
    expect(placeReach([50.3, 73.5, 151])).toMatchObject({ miles: 74, count: 2, capped: true });
  });

  it("the 10th past 150: the cap decides", () => {
    // The farthest of the 9 is 108 miles, a whole number, which is its own mile
    // (spec 2.3, "rounded up to the mile", as the test above).
    const d = [...Array.from({ length: 9 }, (_, i) => 100 + i), 150.4, 151];
    expect(placeReach(d)).toMatchObject({ miles: 108, count: 9, capped: true });
  });

  it("nobody within 150 miles: the nearest 3, said so", () => {
    expect(placeReach([716, 820, 830, 900])).toEqual({ miles: null, count: 3, capped: false, beyondCap: true });
    expect(placeReach([716, 820])).toMatchObject({ count: 2, beyondCap: true });
  });
});

describe("§2.6 the widen link: the next step out, only when it finds more", () => {
  it("the first of 1, 2, 5, 10, 25, 50 above the reach, when it finds more", () => {
    expect(widenMiles(2, [0.3, 1.5, 4.0])).toBe(5);
    expect(widenMiles(1, [0.3, 0.9, 1.6])).toBe(2);
  });

  it("none when no step finds more, and none past 50 miles", () => {
    expect(widenMiles(2, [0.3, 1.5])).toBeNull();
    expect(widenMiles(43, [26, 48])).toBe(50);
    expect(widenMiles(43, [26, 80])).toBeNull();
    expect(widenMiles(137, [136, 140])).toBeNull();
  });

  it("the link reads Search within N miles (the 3 Nov wording)", () => {
    expect((rules.widenLabel as unknown as (m: number) => string)(10)).toBe("Search within 10 miles");
  });
});

// ── 4.2, 4.3 The rail's numbers ──────────────────────────────────────────────

const EPOCH = new Date("2026-01-01T00:00:00Z");
const person = (id: string, over: Partial<DirectoryEntry> = {}): DirectoryEntry => ({
  id,
  slug: id,
  name: `Person ${id}`,
  first: "Person",
  last: id,
  registeredWith: reg("UKCP"), memberOf: [],
  town: "London, UK",
  country: "United Kingdom",
  settings: [],
  clientTypes: [],
  workTypes: [],
  tradingName: "",
  website: "",
  languages: "English",
  bio: "",
  feePerSession: "",
  concessionaryRate: "",
  concessions: [],
  areasOfExperience: [],
  alsoTrainedIn: [],
  specialistTrainings: [],
  access: [],
  lat: null,
  lng: null,
  hasPhoto: false,
  updatedAt: EPOCH,
  ...over,
});

describe("§4.2 and §4.3 the rail: each number is the list ticking it gives", () => {
  const POP = [
    person("a", { languages: "English, Italian, French", settings: ["In person", "Online"] }),
    person("b", { languages: "English, Italian", settings: ["In person"] }),
    person("c", { languages: "Italian", settings: ["Online"] }),
    person("d", { languages: "English, French", registeredWith: reg("BACP"), memberOf: [] }),
    person("e", { languages: "English", registeredWith: reg("HCPC"), memberOf: [] }),
  ];
  const counts = (facets: { value: string; count: number }[]) => Object.fromEntries(facets.map((f) => [f.value, f.count]));

  it("English is offered in Languages like any language (ruled 5 Nov)", () => {
    expect(counts(facetDirectory(POP).facets.languages)).toMatchObject({ English: 4 });
    expect(counts(facetDirectory(POP, { languages: ["Italian"] }).facets.languages)).toMatchObject({ English: 2 });
  });

  it("Languages narrows: Italian and French means both; ticking one never raises another", () => {
    expect(counts(facetDirectory(POP).facets.languages)).toMatchObject({ Italian: 3, French: 2 });
    const r = facetDirectory(POP, { languages: ["Italian"] });
    expect(r.total).toBe(3);
    expect(counts(r.facets.languages)).toMatchObject({ Italian: 3, French: 1 });
    expect(facetDirectory(POP, { languages: ["Italian", "French"] }).total).toBe(1);
  });

  it("Setting narrows too: In person and Online means both", () => {
    expect(facetDirectory(POP, { setting: ["In person", "Online"] }).entries.map((e) => e.id)).toEqual(["a"]);
  });

  it("Registered with and Member of are both groups (Alan, 6 Nov); a typed name is searched, never an option", () => {
    const pop = [
      person("p", { registeredWith: reg("UKCP", "BACP"), memberOf: membershipsShown([{ body: "PINK" }, { body: "other", name: "Hearthstone Collective" }]) }),
      person("q", { registeredWith: reg("UKCP"), memberOf: membershipsShown([{ body: "PINK" }, { body: "BPS" }]) }),
    ];
    expect(counts(facetDirectory(pop, { registeredWith: ["UKCP"] }).facets.registeredWith)).toEqual({ UKCP: 2, BACP: 1 });
    expect(facetDirectory(pop, { registeredWith: ["UKCP", "BACP"] }).entries.map((e) => e.id)).toEqual(["p"]);
    expect(facetDirectory(pop, {}).facets.memberOf.map((f) => f.value).sort()).toEqual(["BPS", "PINK"]);
    expect(facetDirectory(pop, { memberOf: ["PINK", "BPS"] }).entries.map((e) => e.id)).toEqual(["q"]);
    expect(facetDirectory(pop, { q: "Hearthstone" }).entries.map((e) => e.id)).toEqual(["p"]);
    expect(facetDirectory(pop, { q: "British Association for Counselling" }).entries.map((e) => e.id)).toEqual(["p"]);
  });

  it("Registered with narrows too (Alan, 6 Nov): UKCP and BACP means both, so nobody here", () => {
    const r = facetDirectory(POP, { registeredWith: ["UKCP"] });
    expect(r.total).toBe(3);
    expect(counts(r.facets.registeredWith)).toEqual({ UKCP: 3 });
    expect(facetDirectory(POP, { registeredWith: ["UKCP", "BACP"] }).total).toBe(0);
  });

  it("an option nobody in the list holds never appears, except a ticked one", () => {
    const r = facetDirectory(POP, { languages: ["French"] });
    expect(r.facets.registeredWith.map((f) => f.value).sort()).toEqual(["BACP", "UKCP"]);
    const none = facetDirectory(POP, { registeredWith: ["HCPC"], languages: ["Italian"] });
    expect(none.total).toBe(0);
    expect(none.facets.registeredWith.find((f) => f.value === "HCPC")?.selected).toBe(true);
  });
});

describe("§1.3 addresses are never text", () => {
  it("town, country and postcode never match a typed word", () => {
    const pop = [person("m", { town: "Harrow, Middlesex", bio: "Adults." }), person("b", { town: "Berlin", country: "Germany" })];
    expect(facetDirectory(pop, { q: "sex" }).total).toBe(0);
    expect(facetDirectory(pop, { q: "berlin" }).total).toBe(0);
    expect(facetDirectory(pop, { q: "Germany" }).total).toBe(0);
  });

  it("a trading name is text, never a name", () => {
    const pop = [person("t", { tradingName: "Bermondsey Therapy" })];
    expect(facetDirectory(pop, { q: "Bermondsey" }).total).toBe(1);
    expect(rules.matchesName({ first: "Person", last: "t", tradingName: "Bermondsey Therapy" }, "Bermondsey Therapy")).toBe(false);
  });
});
