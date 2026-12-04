// One source of truth for the "find a therapist" search affordance, so the
// directory page and the homepage widget cannot drift apart. The single box
// does name / town / keyword / postcode — a postcode or a place name ranks by
// distance. Import these everywhere the box appears.
// 🛑 SHORT ENOUGH FOR A PHONE: a longer placeholder truncates at 390px and reads
// as a broken box, and a placeholder that INSTRUCTS is what docs/copy-style.md
// cuts. It names the three kinds of thing you can type, in the order people
// try them; a postcode is a town by another name here.
//
// The rules below are docs/find-a-therapist-spec.md's (the maintainer approved it on Wed
// 4 Nov 2026), each named by its section. They are pure and client-safe: the
// suggestions while typing share the place ranking with Enter.
import { DIRECTORY_WORD_LIST } from "./directory-word-list.js";
import { isLondonBorough, nationOf } from "./directory-known-places.js";
import { joinAnd } from "./format.js";
import { nameOf } from "./member-name.js";

export { DIRECTORY_WORD_LIST };

export const THERAPIST_SEARCH_PLACEHOLDER = "Name, town or topic";
export const THERAPIST_SEARCH_ARIA = "Search therapists by name, town, keyword or postcode";

// ── 1.1 Reading the words ────────────────────────────────────────────────────

/** The query is cut here. */
export const MAX_QUERY_CHARS = 100;

const TITLES = new Set(["dr", "mr", "mrs", "ms", "miss", "mx", "prof", "professor", "revd"]);

/** Lower case, accents folded: "Áine" is "aine". */
export function fold(s: string): string {
  return s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Every word in a text, folded: apostrophes closed up ("O'Hara" is "ohara"),
 *  split on anything else not a letter or digit (a hyphen too, so a hyphenated
 *  name is matched by its parts and, part by part, whole). */
export function textWords(s: string): string[] {
  return fold(s)
    .replace(/['’‘`]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** The query's words, before one-letter words go: titles dropped. */
function queryTokens(q: string): string[] {
  return textWords(q.slice(0, MAX_QUERY_CHARS)).filter((w) => !TITLES.has(w));
}

/** The words a search reads (1.1): cut at 100 characters, titles and one-letter
 *  words dropped, accents folded. */
export function searchWords(q: string): string[] {
  return queryTokens(q).filter((w) => w.length > 1);
}

/** A query made only of one-letter words ("N", "a b") is not searched. */
export function tooShortToSearch(q: string): boolean {
  const t = queryTokens(q);
  return t.length > 0 && t.every((w) => w.length === 1);
}

const OUTWARD = /^[A-Z]{1,2}\d[A-Z\d]?$/;
const INWARD = /^\d[A-Z]{2}$/;
const FULL = /^([A-Z]{1,2}\d[A-Z\d]?)(\d[A-Z]{2})$/;

/**
 * A UK postcode anywhere in the query (1.1, 1.2): a full postcode in any
 * spacing or case ("EC1A 1BB", "ec1a1bb"), a district ("EC1A"), or a sector read as
 * its district ("EC1A 1"). `rest` is every other word, for the text filter.
 * Two letters alone ("SW") and another country's postcode are text.
 */
export function postcodeInQuery(q: string): { postcode: string; rest: string[] } | null {
  const tokens = q.slice(0, MAX_QUERY_CHARS).trim().split(/[\s,]+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!.toUpperCase();
    const next = tokens[i + 1]?.toUpperCase();
    let postcode: string | null = null;
    let used = 1;
    const full = t.match(FULL);
    if (full) postcode = `${full[1]} ${full[2]}`;
    else if (OUTWARD.test(t)) {
      if (next && INWARD.test(next)) {
        postcode = `${t} ${next}`;
        used = 2;
      } else {
        postcode = t;
        if (next && /^\d$/.test(next)) used = 2;
      }
    }
    if (postcode) {
      const rest = [...tokens.slice(0, i), ...tokens.slice(i + used)].join(" ");
      return { postcode, rest: searchWords(rest) };
    }
  }
  return null;
}

/**
 * A UK postcode as it is written: capitals, one space before the inward code.
 * "ec1a1bb" → "EC1A 1BB", "EC1A" → "EC1A". Anything else comes back trimmed.
 */
export function formatPostcode(raw: string): string {
  const compact = raw.replace(/\s+/g, "").toUpperCase();
  const full = compact.match(FULL);
  if (full) return `${full[1]} ${full[2]}`;
  return OUTWARD.test(compact) ? compact : raw.trim();
}

// ── 1.3 What text matches ────────────────────────────────────────────────────
//
// 🛑 A WORD MATCHES WHERE A WORD BEGINS. "sex" finds
// "sexual" and never "Middlesex" or "Essex". Every word must match, in any
// order, in any field. A topic from the Society's own list (a member's areas of
// experience) also matches inside its word. Addresses are never text: a place
// typed into the box is a place search, and "London" must not find
// "Londonderry".

/** What a text search reads for one listing: `words` (name, trading name,
 *  accreditation, languages, bio) match where a word begins; `topics`, the
 *  member's ticks on the Society's own list, match anywhere inside. */
export type SearchText = { words: string; topics?: readonly string[] };

/** A plural also matches its singular: four or more letters ending in "s",
 *  except after "ss", "us" or "is" ("loss", "status", "Davis" stay as typed). */
function withSingular(w: string): string[] {
  return w.length >= 4 && w.endsWith("s") && !/(ss|us|is)$/.test(w) ? [w, w.slice(0, -1)] : [w];
}

const LIST_LINES: string[][][] = DIRECTORY_WORD_LIST.map((line) => line.map((entry) => textWords(entry)));

/** One typed word, or a phrase off the word list: matched by any of `alts`. */
type Group = { typed: string[]; alts: string[][] };

/** Read the query's words into groups: a run of words that is an entry on the
 *  word list becomes that line's equivalents, longest entry first. */
function groupsOf(words: string[]): Group[] {
  const out: Group[] = [];
  for (let i = 0; i < words.length; ) {
    let hit: { len: number; line: string[][] } | null = null;
    for (const line of LIST_LINES) {
      for (const entry of line) {
        if (entry.length === 0 || (hit && entry.length <= hit.len)) continue;
        const run = words.slice(i, i + entry.length);
        const same = run.length === entry.length && run.every((w, k) => withSingular(w).includes(entry[k]!) || w === entry[k]);
        if (same) hit = { len: entry.length, line };
      }
    }
    if (hit) {
      out.push({ typed: words.slice(i, i + hit.len), alts: hit.line });
      i += hit.len;
    } else {
      out.push({ typed: [words[i]!], alts: withSingular(words[i]!).map((w) => [w]) });
      i += 1;
    }
  }
  return out;
}

const phraseAt = (hay: string[], alt: string[]): boolean =>
  hay.some((_, j) => alt.every((w, k) => hay[j + k]?.startsWith(w) === true));

/** THE TEXT RULE, in one place: does this query match this listing? No words
 *  (an empty query, or only one-letter words) match everything. */
export function matchesListing(text: SearchText, q: string): boolean {
  const words = searchWords(q);
  if (words.length === 0) return true;
  const hay = textWords(text.words);
  const topics = (text.topics ?? []).map(fold);
  return groupsOf(words).every(
    (g) => g.alts.some((alt) => phraseAt(hay, alt)) || (g.typed.length === 1 && topics.some((t) => t.includes(g.typed[0]!))),
  );
}

/** `matchesListing` over one string of words. */
export function matchesText(haystack: string, q: string): boolean {
  return matchesListing({ words: haystack }, q);
}

// ── Names ────────────────────────────────────────────────────────────────────

type Named = { name?: string | null; first?: string | null; last?: string | null };

/** Every whole word of a person's first, last and full name, folded: a
 *  hyphenated name gives its parts. Never a trading name. */
export function nameWordsOf(m: Named): Set<string> {
  return new Set([m.name, m.first, m.last].flatMap((s) => textWords(s ?? "")).filter((w) => !TITLES.has(w)));
}

/** Is every word a whole word of this person's name? */
export function personNamed(m: Named, words: string[]): boolean {
  if (words.length === 0) return false;
  const own = nameWordsOf(m);
  return words.every((w) => own.has(w));
}

/** The terms a match has to satisfy (kept for the staff screens' simple box). */
export function searchTerms(q: string): string[] {
  return q.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/** Every term appears where a word begins. No terms → everything matches. */
export function matchesAllTerms(haystack: string, terms: string[]): boolean {
  if (terms.length === 0) return true;
  return terms.every((t) => matchesText(haystack, t));
}

/** The fields that hold a person's NAME, as one string to search. `name` is the
 *  shown name (`full_name`, title and all); the pair stands in without one. */
export function nameHaystack(m: { name?: string | null; first?: string | null; last?: string | null; tradingName?: string | null }): string {
  return [nameOf({ fullName: m.name, firstName: m.first, lastName: m.last }), m.tradingName].filter(Boolean).join(" ");
}

/** Is this query somebody's name? A person's name only, never a trading name:
 *  "London Therapy Rooms" must not turn "London" into a name. */
export function matchesName(m: Named & { tradingName?: string | null }, q: string): boolean {
  const terms = searchTerms(q);
  return terms.length > 0 && matchesAllTerms(nameHaystack({ name: m.name, first: m.first, last: m.last }), terms);
}

// ── 1.2 What a typed search is taken to mean ─────────────────────────────────

export type ReadingFacts = {
  postcode: boolean;
  /** Two or more words, each a whole word of one listed person's name. */
  fullName: boolean;
  /** The place lookup's answer: a city, town, village, area or country
   *  ("major"), a hamlet, locality or national park ("minor"), or none. */
  place: "major" | "minor" | null;
  /** The place is the whole query (false: other words came with it). */
  placeIsWholeQuery: boolean;
  /** Those other words match somebody as text, somewhere on the register. */
  otherWordsMatchSomeone: boolean;
  /** One word that is a whole first or last name of a listed person. */
  singleName: boolean;
  /** The whole query matches somebody as text. */
  textMatches: boolean;
};

export type Reading = "postcode" | "name" | "place" | "placeAndTopic" | "text" | "minorPlace" | "nothing";

/** 1.2, in order, stopping at the first that fits. */
export function chooseReading(f: ReadingFacts): Reading {
  if (f.postcode) return "postcode";
  if (f.fullName) return "name";
  if (f.place === "major") {
    if (f.placeIsWholeQuery) return "place";
    return f.otherWordsMatchSomeone ? "placeAndTopic" : "text";
  }
  if (f.singleName) return "name";
  if (f.textMatches) return "text";
  if (f.place === "minor" && f.placeIsWholeQuery) return "minorPlace";
  return "nothing";
}

// ── 1.6 Did you mean ─────────────────────────────────────────────────────────

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const here = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = here;
    }
  }
  return row[b.length]!;
}

/** How many letters a word may be out and still be a near miss. */
const allowance = (len: number) => (len < 4 ? 0 : len <= 6 ? 1 : 2);

/**
 * A near miss for what found nobody (1.6): word by word, one letter different
 * for a word of 4 to 6 letters, two for 7 or more, never under 4. The closest
 * candidate, as it is written ("Áine Fennick-Brookes"), or null.
 */
export function didYouMean(typed: string, candidates: readonly string[]): string | null {
  const t = fold(typed).trim().split(/\s+/).filter(Boolean);
  if (t.length === 0) return null;
  let best: { c: string; d: number } | null = null;
  for (const c of candidates) {
    const cw = fold(c).trim().split(/\s+/).filter(Boolean);
    if (cw.length !== t.length) continue;
    let total = 0;
    let ok = true;
    for (let i = 0; i < t.length && ok; i++) {
      const d = editDistance(t[i]!, cw[i]!);
      if (d > allowance(t[i]!.length)) ok = false;
      total += d;
    }
    if (ok && total > 0 && (!best || total < best.d)) best = { c, d: total };
  }
  return best?.c ?? null;
}

// ── 2.1 One ranking for a place name, UK and abroad ──────────────────────────

export type PlaceKind = "country" | "nation" | "county" | "capital" | "city" | "council" | "town" | "suburb" | "village" | "hamlet" | "island" | "locality";

export type PlaceShape = { type: "Polygon"; coordinates: [number, number][][] } | { type: "MultiPolygon"; coordinates: [number, number][][][] };

/** One place a lookup answered with. */
export type PlaceCandidate = {
  /** The place's own name ("Lisboa", "Greater London"). */
  name: string;
  /** Its English name, the one the page uses ("Lisbon", "London"). */
  english?: string;
  kind: PlaceKind;
  uk: boolean;
  population?: number;
  /** County, or the borough or district for a suburb. */
  county?: string;
  /** Its UK nation ("England"), when the geocoder gave one. */
  nation?: string;
  /** Its other names the geocoder gave: local, Welsh, Gaelic, alternative ("Caerdydd", "Ynys Môn"). */
  aliases?: string[];
  country: string;
  centre: { lat: number; lng: number };
  /** The boundary, or none: a place with no boundary is searched by distance alone. */
  shape?: PlaceShape;
};

export const KIND_ORDER: Record<PlaceKind, number> = {
  country: 0,
  nation: 1,
  capital: 2,
  city: 3,
  county: 4,
  council: 5,
  town: 6,
  island: 7,
  suburb: 8,
  village: 9,
  hamlet: 10,
  locality: 11,
};

/** The places a city or capital abroad beats (2.1, 1). */
const SMALL_UK = new Set<PlaceKind>(["village", "hamlet", "locality"]);

/** A place abroad counts as a city (2.1, 1) only when it is a capital or this
 *  big: Nominatim calls Paul, Idaho (1,195 people) a city; Kilkenny (27,184)
 *  is one. */
const CITY_ABROAD_MIN_POPULATION = 10_000;

/** A "city" abroad smaller than that weighs as a town against the UK; with no
 *  population it keeps its kind. The place itself keeps its kind (Galway is a
 *  city, never a minor place). */
const asRankedAbroad = (p: PlaceCandidate): PlaceCandidate =>
  p.kind === "city" && p.population != null && p.population < CITY_ABROAD_MIN_POPULATION ? { ...p, kind: "town" } : p;

/** Abroad, the kinds a visitor may well mean by a word alone (2.1, 6). */
const WORLD_MAJOR = new Set<PlaceKind>(["country", "nation", "county", "capital", "city", "island"]);

/** A minor place (1.2, 7), read as one only when no name or text matched: a
 *  UK hamlet or locality, or a town or smaller abroad ("Ada" is a village in
 *  Romania, "Martin" a town in Slovakia: both stay names). */
export const isMinorPlace = (p: PlaceCandidate): boolean => (p.uk ? p.kind === "hamlet" || p.kind === "locality" : !WORLD_MAJOR.has(p.kind));

export const englishName = (p: PlaceCandidate): string => p.english ?? p.name;

/** Straight-line miles between two points (haversine). */
export function milesApart(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 3958.8;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** About a kilometre, in miles: two answers this close, of one name, are one place. */
const SAME_PLACE_MILES = 0.62;

/** Two answers for one place (2.1, 2): the same English name, and centres
 *  within about a kilometre, or one lying inside the other's shape (a town and
 *  its boundary; Kent the locality and Kent the county). */
export function samePlace(a: PlaceCandidate, b: PlaceCandidate): boolean {
  if (fold(englishName(a)) !== fold(englishName(b)) || a.uk !== b.uk) return false;
  const close = milesApart(a.centre, b.centre) < SAME_PLACE_MILES && (!a.county || !b.county || fold(a.county) === fold(b.county));
  return close || (!!a.shape && insideShape(b.centre, a.shape)) || (!!b.shape && insideShape(a.centre, b.shape));
}

/** Kinds a UK county answer of the same name makes a council area of: Swindon
 *  and Newport's unitary areas come back as counties (and, answered twice, the
 *  second county joins the council area the first already made). */
const COUNCIL_TOWNS = new Set<PlaceKind>(["city", "town", "council"]);

/** One answer for two that are one place: the one with the boundary (else the
 *  bigger kind), its centre and area; its population, else the other's (of one
 *  kind, the bigger: Kilkenny's two city answers); and a UK
 *  county with a town or city of its name inside it is that council area. */
function oneAnswer(a: PlaceCandidate, b: PlaceCandidate): PlaceCandidate {
  const keep = !!a.shape !== !!b.shape ? (a.shape ? a : b) : KIND_ORDER[b.kind] < KIND_ORDER[a.kind] ? b : a;
  const other = keep === a ? b : a;
  const council = keep.uk && ((keep.kind === "county" && COUNCIL_TOWNS.has(other.kind)) || (other.kind === "county" && COUNCIL_TOWNS.has(keep.kind)));
  const population = keep.kind === other.kind ? Math.max(keep.population ?? 0, other.population ?? 0) : (keep.population ?? other.population ?? 0);
  return { ...keep, ...(council ? { kind: "council" as const } : {}), ...(population > 0 ? { population } : {}) };
}

/** A place's name, or the typed words, as one key: "the" and "Isle of" set
 *  aside at the start, "Saint" as "St", "and" (and so "&") dropped. */
function nameKey(words: readonly string[]): string {
  let w = [...words];
  if (w[0] === "the" && w.length > 1) w = w.slice(1);
  if (w[0] === "isle" && w[1] === "of" && w.length > 2) w = w.slice(2);
  return w
    .filter((x) => x !== "and")
    .map((x) => (x === "saint" ? "st" : x))
    .join(" ");
}

/** Words a UK place's name may carry after it ("Oxford UK", "Cambridge England"). */
const UK_WORDS = ["uk", "gb", "great", "britain", "united", "kingdom"];

/**
 * Does this answer name the typed words (2.1)? Its name or English name is the
 * words, case and accents aside; or begins with them before "upon" or "on"
 * ("Kingston upon Thames" for "Kingston", 4); or is their first words, the
 * rest naming its county, country or, for a UK place, its nation or the UK
 * ("Denton Manchester", "Oxford UK"). Both sides are read by `nameKey`, and an
 * answer's other names count too ("Caerdydd"). With `nearMiss`,
 * also one letter from them, in four or more ("Londn" is London): asked only
 * when no answer names the words exactly, so Hayle never beats Hayes. The geocoder's
 * guesses at other words ("sex" as Selangor) do not.
 */
export function placeNamedBy(p: PlaceCandidate, words: readonly string[], nearMiss = false): boolean {
  const key = nameKey(words);
  if (!key) return false;
  const nation = p.uk ? (p.nation ?? (p.county ? nationOf(p.county) : null)) : null;
  const around = new Set([...searchWords([p.county ?? "", p.country, nation ?? ""].join(" ")), ...(p.uk ? UK_WORDS : [])]);
  return [p.name, englishName(p), ...(p.aliases ?? [])].some((n) => {
    const own = nameKey(searchWords(n));
    if (!own) return false;
    if (own === key || own.startsWith(`${key} upon `) || own.startsWith(`${key} on `)) return true;
    // One letter out, in a word of four or more, is the geocoder reading a slip ("Londn").
    if (nearMiss && key.length >= 4 && editDistance(own, key) <= 1) return true;
    return key.startsWith(`${own} `) && key.slice(own.length + 1).split(" ").every((w) => around.has(w));
  });
}

/** Within one side, kind first, then population between two of one kind that
 *  both carry one, then the geocoder's order (a stable sort). */
const byKind = (a: PlaceCandidate, b: PlaceCandidate) =>
  KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.kind === b.kind && a.population != null && b.population != null ? b.population - a.population : 0);

/**
 * 2.1: one ranking, the chosen place first. One place answered twice is one
 * answer (`samePlace`, `oneAnswer`): a settlement inside a council area of
 * its name has the area's boundary (Watford, Swindon, Hackney). Then UK
 * against abroad: only a country abroad beats a UK town or bigger, and a
 * capital or city abroad beats only a UK village or hamlet (a city abroad of
 * under 10,000 people ranks as a town: Paul is Paul, Cornwall, not Paul,
 * Idaho). Then kind, then population.
 */
export function rankPlaces(_typed: string, candidates: readonly PlaceCandidate[]): PlaceCandidate[] {
  const merged: PlaceCandidate[] = [];
  for (const c of candidates) {
    const dup = merged.findIndex((o) => samePlace(o, c));
    if (dup >= 0) merged[dup] = oneAnswer(merged[dup]!, c);
    else merged.push(c);
  }
  const uk = merged.filter((p) => p.uk).sort(byKind);
  const abroad = merged.filter((p) => !p.uk).sort(byKind);
  const u = uk[0];
  const a = abroad.map(asRankedAbroad).sort(byKind)[0];
  const abroadWins = !!a && (!u || a.kind === "country" || ((a.kind === "capital" || a.kind === "city") && SMALL_UK.has(u.kind)));
  return abroadWins ? [...abroad, ...uk] : [...uk, ...abroad];
}

/**
 * The rest of a ranking, under "Other places called …" (2.1, 5): the other UK
 * places, and a place abroad only when a visitor may well have meant it (a
 * country, a capital, a city or county of a bigger kind than the one chosen,
 * one of its kind with more people, or any place with more people than it when
 * its population is known).
 * Cambridge, Massachusetts is smaller than Cambridge; Boston, Massachusetts is
 * not; a village in Iowa is no Lewis, and a town in Jamaica no Hayes.
 */
export function otherPlaces(chosen: PlaceCandidate, ranked: readonly PlaceCandidate[]): PlaceCandidate[] {
  return ranked.filter(
    (p) =>
      p !== chosen &&
      !samePlace(p, chosen) &&
      (p.uk ||
        p.kind === "country" ||
        p.kind === "capital" ||
        ((p.kind === "city" || p.kind === "county") && KIND_ORDER[p.kind] < KIND_ORDER[chosen.kind]) ||
        (p.kind === chosen.kind && (p.population ?? 0) > (chosen.population ?? 0)) ||
        (chosen.population != null && (p.population ?? 0) > chosen.population)),
  );
}

const ARTICLE = /^(united |isle of |netherlands$|philippines$|bahamas$|gambia$|maldives$|seychelles$|czech republic$|dominican republic$|central african republic$)|( islands)$/i;

/** The UK islands called "the Isle of …", which the geocoder names by the
 *  word alone ("Lewis"). */
const ISLE_OF = new Set(["lewis", "harris", "skye", "arran", "mull", "bute", "islay", "jura", "iona", "eigg", "rum", "coll", "tiree", "barra", "raasay", "gigha", "cumbrae", "sheppey", "thanet", "grain", "portland", "wight"]);

/** "the United States", "the Isle of Lewis". */
function withArticle(name: string, p?: PlaceCandidate): string {
  if (p?.uk && p.kind === "island" && ISLE_OF.has(fold(name))) return `the Isle of ${name}`;
  return /^the /i.test(name) ? name : ARTICLE.test(name) ? `the ${name}` : name;
}

/**
 * How the line, the pin and "Other places called …" name a place (1.4, 2.1 6):
 * its own English name, never the visitor's spelling, with its county or area
 * when another place in `all` shares that name ("Denton, Greater Manchester"),
 * or its country when it is abroad with no county and is neither a capital nor
 * a city of a million people ("Kilkenny, Ireland"; Paris stays "Paris").
 * A nation tells them apart only when another of the name is in another nation
 * or abroad ("Newport, Wales", never "Cambridge, England"). Greater London is
 * "London" here, and so is a London suburb's borough that repeats its name
 * ("Chelsea, London").
 */
/** A city abroad this big is named alone, beside namesakes (2.1, 6). */
const KNOWN_CITY_POPULATION = 1_000_000;

export function placeLineName(chosen: PlaceCandidate, all: readonly PlaceCandidate[]): string {
  const base = withArticle(englishName(chosen), chosen);
  const namesakes = all.filter((p) => p !== chosen && !samePlace(p, chosen) && fold(englishName(p)) === fold(englishName(chosen)));
  if (namesakes.length === 0) return base;
  // Abroad with no county or area of its own: its country ("Kilkenny,
  // Ireland"), unless it is a capital or a city of a million people, which
  // its name alone names (Paris, New York). After a comma a country takes no
  // "the" ("Denton, United States").
  if (!chosen.county) {
    const known = chosen.kind === "capital" || (chosen.kind === "city" && (chosen.population ?? 0) >= KNOWN_CITY_POPULATION);
    return !chosen.uk && !known && chosen.country && fold(chosen.country) !== fold(base) ? `${base}, ${chosen.country.replace(/^the /i, "")}` : base;
  }
  let area = chosen.county.replace(/^(the )?(london borough of|royal borough of)\s+/i, "");
  if (fold(area) === "greater london") area = "London";
  if (fold(area).includes(fold(englishName(chosen)))) {
    if (!isLondonBorough(area)) return base;
    area = "London";
  }
  const nation = chosen.uk ? nationOf(area) : null;
  if (nation && fold(nation) === fold(area)) {
    const elsewhere = namesakes.some((p) => !p.uk || (p.county != null && nationOf(p.county) != null && nationOf(p.county) !== nation));
    if (!elsewhere) return base;
  }
  return fold(area) === fold(base) ? base : `${base}, ${area}`;
}

/** A place's boundary for the count line: a town, city, borough, island or
 *  city abroad is a "settlement"; a county, nation or country a "region". */
export function boundaryOf(p: PlaceCandidate): "settlement" | "region" | undefined {
  if (!p.shape) return undefined;
  return p.kind === "county" || p.kind === "nation" || p.kind === "country" ? "region" : "settlement";
}

// ── 2.2 What "inside" means ──────────────────────────────────────────────────

function inRing(pt: { lat: number; lng: number }, ring: readonly (readonly [number, number])[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if (yi > pt.lat !== yj > pt.lat && pt.lng < ((xj - xi) * (pt.lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const inPolygon = (pt: { lat: number; lng: number }, rings: readonly (readonly (readonly [number, number])[])[]) =>
  rings.length > 0 && inRing(pt, rings[0]!) && !rings.slice(1).some((hole) => inRing(pt, hole));

/** Is the point inside the boundary shape (GeoJSON, [lng, lat]), holes and
 *  islands included? Never its bounding rectangle. */
export function insideShape(pt: { lat: number; lng: number }, shape: unknown): boolean {
  const s = shape as { type?: string; coordinates?: unknown } | null;
  if (!s || !Array.isArray(s.coordinates)) return false;
  if (s.type === "Polygon") return inPolygon(pt, s.coordinates as [number, number][][]);
  if (s.type === "MultiPolygon") return (s.coordinates as [number, number][][][]).some((p) => inPolygon(pt, p));
  return false;
}

// ── 2.3 How far a place search reaches; 2.6 the widen link ───────────────────

/** Every place search stops here (2 Nov, as built). */
export const PLACE_CAP_MILES = 150;
/** The list reaches to the 10th-nearest listed therapist. */
export const PLACE_NEAREST = 10;
/** With nobody within the cap, the nearest this many. */
export const BEYOND_CAP_SHOWN = 3;
/** A list reaching this far or less is "near" the place. */
export const NOBODY_NEAR_MILES = 25;

/** A distance as a list row shows it, to the tenth of a mile. The count line
 *  compares this with 25, so a row reading "25 mi" is within 25. */
export const shownMiles = (miles: number): number => Math.round(miles * 10) / 10;

export type PlaceReach = {
  /** Everyone within this many miles; null when nobody is within the cap. */
  miles: number | null;
  count: number;
  /** The cap left fewer than 10. */
  capped: boolean;
  /** Nobody within the cap: the nearest 3. */
  beyondCap: boolean;
};

/**
 * 2.3: the 10th-nearest listed therapist's distance, rounded up to the mile
 * (never under a mile), and everyone within it, counted over everyone listed.
 * With fewer than 10 within 150 miles, those; with nobody, the nearest 3.
 */
export function placeReach(distances: readonly number[]): PlaceReach {
  const sorted = [...distances].sort((a, b) => a - b);
  const within = sorted.filter((d) => d <= PLACE_CAP_MILES);
  if (within.length === 0) return { miles: null, count: Math.min(BEYOND_CAP_SHOWN, sorted.length), capped: false, beyondCap: true };
  const capped = within.length < PLACE_NEAREST;
  const nth = capped ? within[within.length - 1]! : within[PLACE_NEAREST - 1]!;
  const miles = Math.max(1, Math.ceil(nth));
  return { miles, count: sorted.filter((d) => d <= miles).length, capped, beyondCap: false };
}

/** The steps the widen link offers, in miles. */
export const AREA_STEPS_MILES = [1, 2, 5, 10, 25, 50] as const;

/** Under this many results, a place search offers the next step out. */
export const SHORT_LIST = 5;

/**
 * 2.6: the first step above the reach that finds more of `distances` (the
 * ticked list's distances, everyone listed) than the reach does; none past 50
 * miles or the cap.
 */
export function widenMiles(reach: number, distances: readonly number[]): number | null {
  const now = distances.filter((d) => d <= reach).length;
  for (const step of AREA_STEPS_MILES) {
    if (step <= reach) continue;
    if (distances.filter((d) => d <= step).length > now) return step;
  }
  return null;
}

/** The widen link, in the 3 Nov wording. */
export function widenLabel(miles: number): string {
  return `Search within ${miles} miles`;
}

/**
 * Find a therapist's address with the search taken away and the filters kept:
 * the box's ✕. Built from the page's CURRENT query, which a tick applied in
 * place has changed since the page was served, so the page reads it at the
 * click, not at render.
 */
export function clearSearchQuery(search: string): string {
  const drop = new Set(["q", "near", "lat", "lng", "bounds", "areaFor", "radius", "radiusFor", "place", "named", "others", "page"]);
  const p = new URLSearchParams();
  for (const [k, v] of new URLSearchParams(search)) if (!drop.has(k) && v !== "") p.append(k, v);
  const s = p.toString();
  return s ? `?${s}` : "";
}

// ── 1.4 The count line ───────────────────────────────────────────────────────
//
// 🛑 ONE ANSWER, SAID ONE WAY. The list, the map and this line are the server's
// one answer to the query, so the line counts that answer and says what the
// search was taken to mean. Nothing the browser does afterwards (a pan, a
// tapped pin) changes it; a new search does.

/** What the search was taken to mean. */
export type DirectorySearchKind = "none" | "name" | "text" | "point" | "place" | "area" | "tooShort" | "placeDown" | "postcodeDown" | "postcodeUnknown";

export type DirectoryCountInput = {
  kind: DirectorySearchKind;
  total: number;
  /** What was searched for, as the reader should see it: the name or text as
   *  typed, a postcode as written ("EC1A 1BB"), "your location", or the place's
   *  line name ("Denton, Greater Manchester"). */
  label?: string;
  /** A place with a boundary: a town, city, borough, island or city abroad
   *  ("settlement"), or a county, nation or country ("region"). Absent: no
   *  boundary, a postcode, your location. */
  boundary?: "settlement" | "region";
  /** How many of the results are inside the place. */
  inside?: number;
  /** The reach (2.3): the 10th-nearest's distance rounded up to the mile. */
  reachMiles?: number | null;
  /** Miles to the nearest listed therapist, whatever is ticked. */
  nearestMiles?: number | null;
  /** The 150-mile cap left fewer than 10. */
  capped?: boolean;
  /** Nobody within the cap: the results are the nearest 3. */
  beyondCap?: boolean;
  capMiles?: number;
  /** Beyond the cap: where the nearest are, nearest first. */
  nearestPlaces?: string[];
  /** A place plus topic words: the words, as typed. */
  topic?: string;
  /** Something is ticked. */
  filtered?: boolean;
  /** Ticks emptied the list: how many it held before them, and how many of
   *  those were inside. */
  unfilteredTotal?: number;
  unfilteredInside?: number;
};

const therapists = (n: number) => `${n} ${n === 1 ? "therapist" : "therapists"}`;
const milesWord = (n: number) => `${n} ${n === 1 ? "mile" : "miles"}`;
const matchWord = (n: number) => (n === 1 ? "matches" : "match");

/**
 * The one line over the results (1.4, 6), at most two sentences:
 *
 *   194 therapists
 *   1 therapist named “Alan Knowles”
 *   5 therapists match “sex”
 *   17 therapists near EC1A 1BB
 *   10 therapists within 34 miles of Brighton
 *   93 therapists in London
 *   4 therapists in Hackney and 15 more within 3 miles
 *   2 therapists in Kent. Showing the 10 nearest outside it.
 *   3 therapists in Scotland. Nobody else within 150 miles.
 *   No therapists listed in Watford. 13 therapists within 13 miles
 *   No therapists listed in Yorkshire. Showing the 10 nearest outside it.
 *   No therapists listed near Cambridge. 11 therapists within 43 miles
 *   No therapists within 150 miles of X. The nearest are in A, B and C.
 *   3 therapists match “anxiety” in London
 *   44 therapists in this area
 */
export function directoryCountLine(c: DirectoryCountInput): string {
  const label = c.label ?? "";
  switch (c.kind) {
    case "tooShort":
      return `“${label}” is too short to search`;
    case "placeDown":
      return `Place search isn't working just now. Showing therapists whose details match “${label}”.`;
    case "postcodeDown":
      return "We couldn't look up postcodes just now.";
    case "postcodeUnknown":
      return `We couldn't find the postcode ${label}. Check it and try again.`;
    default:
      break;
  }
  if (c.kind === "point" || c.kind === "place") return placeLine(c, label);
  if (c.total === 0) {
    if (c.filtered) {
      if (c.kind === "area") return "No therapists in this area match these filters";
      if (c.kind === "name" || c.kind === "text") return `No therapists match “${label}” and these filters`;
      return "No therapists match these filters";
    }
    if (c.kind === "area") return "No therapists in this area";
    if (c.kind === "none") return "No therapists are listed just now";
    return `No therapists match “${label}”`;
  }
  switch (c.kind) {
    case "name":
      return `${therapists(c.total)} named “${label}”`;
    case "text":
      return `${therapists(c.total)} ${matchWord(c.total)} “${label}”`;
    case "area":
      return `${therapists(c.total)} in this area`;
    default:
      return therapists(c.total);
  }
}

function placeLine(c: DirectoryCountInput, label: string): string {
  const total = c.total;
  const inside = c.inside ?? 0;
  const boundary = c.boundary ?? (inside > 0 ? "settlement" : undefined);
  const reach = c.reachMiles ?? null;
  const nearest = c.nearestMiles == null ? null : shownMiles(c.nearestMiles);
  const cap = c.capMiles ?? PLACE_CAP_MILES;
  if (c.beyondCap && total > 0) {
    const where = (c.nearestPlaces ?? []).filter(Boolean);
    const tail = where.length === 0 ? "" : ` The nearest ${total === 1 ? "is" : "are"} in ${joinAnd(where)}.`;
    return `No therapists within ${cap} miles of ${label}.${tail}`;
  }
  if (c.topic != null) {
    if (total === 0) return `No therapists near ${label} match “${c.topic}”.`;
    const where = boundary && inside === total ? "in" : "near";
    return `${therapists(total)} ${matchWord(total)} “${c.topic}” ${where} ${label}`;
  }
  if (total === 0) {
    const before = c.unfilteredTotal ?? 0;
    if (c.filtered && before > 0) return `None of the ${therapists(before)} ${scopeOf(c, label, boundary)} match these filters`;
    if (c.filtered) return `No therapists match these filters near ${label}`;
    return `No therapists listed near ${label}`;
  }
  if (boundary && inside > 0) {
    const more = total - inside;
    if (more === 0) return c.capped && inside < PLACE_NEAREST ? `${therapists(inside)} in ${label}. Nobody else within ${cap} miles.` : `${therapists(total)} in ${label}`;
    if (boundary === "region") return `${therapists(inside)} in ${label}. Showing the ${more} nearest outside it.`;
    return `${therapists(inside)} in ${label} and ${more} more within ${milesWord(reach ?? 0)}`;
  }
  if (boundary === "region") {
    return c.capped ? `No therapists listed in ${label}. Showing the ${total} within ${cap} miles.` : `No therapists listed in ${label}. Showing the ${total} nearest outside it.`;
  }
  const near = reach == null || reach <= NOBODY_NEAR_MILES;
  if (boundary === "settlement") {
    if (c.capped && near) return `${therapists(total)} near ${label}`;
    if (nearest != null && nearest > NOBODY_NEAR_MILES) return `No therapists listed near ${label}. ${therapists(total)} within ${milesWord(reach ?? 0)}`;
    return `No therapists listed in ${label}. ${therapists(total)} within ${milesWord(reach ?? 0)}`;
  }
  if (nearest != null && nearest > NOBODY_NEAR_MILES) return `No therapists listed near ${label}. ${therapists(total)} within ${milesWord(reach ?? 0)}`;
  if (near) return `${therapists(total)} near ${label}`;
  return `${therapists(total)} within ${reach} miles of ${label}`;
}

/** What the list ticks emptied was: "within 43 miles of Cambridge". */
function scopeOf(c: DirectoryCountInput, label: string, boundary: "settlement" | "region" | undefined): string {
  const inside = c.unfilteredInside ?? c.inside ?? 0;
  const before = c.unfilteredTotal ?? 0;
  if (c.beyondCap) return `nearest ${label}`;
  if (boundary && inside > 0 && inside === before) return `in ${label}`;
  if (boundary === "region") return `in and near ${label}`;
  const reach = c.reachMiles ?? null;
  if (reach == null || reach <= NOBODY_NEAR_MILES) return `near ${label}`;
  return `within ${reach} miles of ${label}`;
}
