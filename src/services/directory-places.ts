import { and, eq, inArray, notInArray, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { directoryPlaces } from "../db/schema/index.js";
import { knownArea, knownAreas } from "../lib/directory-known-places.js";
import {
  englishName,
  fold,
  milesApart,
  otherPlaces,
  placeLineName,
  placeNamedBy,
  rankPlaces,
  searchWords,
  type PlaceCandidate,
  type PlaceKind,
  type PlaceShape,
} from "../lib/directory-search.js";
import { env } from "../lib/env.js";
import { ORG_ADMIN_HOST } from "../lib/org.js";
import { underNominatimLimit } from "./geocode.js";
import { consume } from "./rate-limit.js";

/**
 * FIND A THERAPIST'S PLACE LOOKUPS (docs/find-a-therapist-spec.md, 2.4 and 2.5).
 *
 * 🛑 POSTCODES.IO FIRST, THEN AT MOST 3 GEOCODER CALLS INSIDE ABOUT 3 SECONDS.
 * postcodes.io's UK place list (free, not rate-limited) is asked for every
 * candidate word set at once: the whole query, its last word, its first word,
 * its last two words. With lib/directory-known-places.ts (the council areas,
 * counties, nations and countries postcodes.io does not hold), it says which
 * words are places and of what kind, so the geocoder is asked only where it
 * can answer:
 *
 *   a UK town or bigger, a borough, county or nation   one UK call; a town or
 *                                                      city typed alone also
 *                                                      one world call, for the
 *                                                      places abroad of its name
 *   a country                                          one world call
 *   a UK village or hamlet                             one world call (a city,
 *                                                      capital or country abroad
 *                                                      may beat it)
 *   the whole query, unknown                           one UK call, and one
 *                                                      world call when none of
 *                                                      its parts is a place
 *   a part of the query, unknown                       no call
 *
 * Candidates are tried in that order, stopping at the first that is a place.
 * Nominatim allows one request a second, through the same gate as member
 * geocoding (`underNominatimLimit`); a call that would start after the
 * deadline is never made. Past the deadline, on a failed call, or past the
 * visitor's limit, the lookup is "down" and the page says so in one line.
 *
 * 🛑 A FAILURE IS NEVER STORED. An answer is, durably, in `directory_places`
 * (pinned for a known area, never evicted; the rest least-used-first past
 * about 20,000 rows). An answered "no such place" is kept in memory for an
 * hour. Nothing a visitor types is stored unless it named a place.
 */

/** The directory's own Nominatim: `DIRECTORY_NOMINATIM_BASE_URL`, else the
 *  one member geocoding uses. The e2e suite points it at tests/e2e/_fat-geo.ts. */
export function directoryNominatimUrl(): string {
  return (env("DIRECTORY_NOMINATIM_BASE_URL") ?? env("NOMINATIM_BASE_URL") ?? "https://nominatim.openstreetmap.org").replace(/\/+$/, "");
}

/** The directory's own postcodes.io: `DIRECTORY_POSTCODES_IO_BASE_URL`, else
 *  the one member geocoding uses. */
export function directoryPostcodesUrl(): string {
  return (env("DIRECTORY_POSTCODES_IO_BASE_URL") ?? env("POSTCODES_IO_BASE_URL") ?? "https://api.postcodes.io").replace(/\/+$/, "");
}

/** A search waits at most this long for its place lookups, queue included. */
export const PLACE_DEADLINE_MS = 3000;
/** At most this many geocoder calls a search. */
export const MAX_GEOCODER_CALLS = 3;
/** Uncached lookups per visitor (the directory's IP rule). */
export const PLACE_LOOKUPS_PER_VISITOR = { limit: 20, windowSeconds: 10 * 60 } as const;
/** Stored places past this many are evicted, least used first (pinned never). */
export const STORED_PLACES_CAP = 20_000;
/** A stored shape is simplified until its JSON is under this. */
export const SHAPE_MAX_BYTES = 50_000;

const NO_PLACE_MS = 60 * 60 * 1000;
const UK_LIST_MS = 24 * 60 * 60 * 1000;
const USER_AGENT = `Harbour/1.0 (https://${ORG_ADMIN_HOST})`;

const noPlace = new Map<string, number>();
const ukListCache = new Map<string, { at: number; list: PlaceCandidate[] }>();

const keyOf = (words: string) => fold(words).replace(/\s+/g, " ").trim();

// ── postcodes.io's UK place list ─────────────────────────────────────────────

const LOCAL_TYPE: Record<string, PlaceKind> = {
  City: "city",
  Town: "town",
  "Suburban Area": "suburb",
  Village: "village",
  Hamlet: "hamlet",
  "Other Settlement": "locality",
};

type PostcodesIoPlace = {
  name_1?: string;
  local_type?: string;
  county_unitary?: string | null;
  district_borough?: string | null;
  latitude?: number;
  longitude?: number;
  population?: number | null;
};

/**
 * postcodes.io's UK places whose name starts with `words` (its own prefix
 * search), as candidates with no boundary. Null when postcodes.io did not
 * answer. Cached by prefix for a day: the suggestions while typing ask it too.
 */
export async function ukPlaceList(words: string, deadline = Date.now() + 2000): Promise<PlaceCandidate[] | null> {
  const key = keyOf(words);
  if (!key) return [];
  const hit = ukListCache.get(key);
  if (hit && Date.now() - hit.at < UK_LIST_MS) return hit.list;
  try {
    const res = await fetch(`${directoryPostcodesUrl()}/places?q=${encodeURIComponent(key)}&limit=20`, {
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(Math.max(1, Math.min(2000, deadline - Date.now()))),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { result?: PostcodesIoPlace[] | null };
    const list = (body.result ?? []).flatMap((p): PlaceCandidate[] => {
      const kind = LOCAL_TYPE[p.local_type ?? ""];
      if (!kind || !p.name_1 || typeof p.latitude !== "number" || typeof p.longitude !== "number") return [];
      const county = (kind === "suburb" ? p.district_borough : null) ?? p.county_unitary ?? p.district_borough ?? undefined;
      return [
        {
          name: p.name_1,
          kind,
          uk: true,
          country: "United Kingdom",
          centre: { lat: p.latitude, lng: p.longitude },
          ...(county ? { county } : {}),
          ...(typeof p.population === "number" ? { population: p.population } : {}),
        },
      ];
    });
    if (ukListCache.size > 5000) ukListCache.clear();
    ukListCache.set(key, { at: Date.now(), list });
    return list;
  } catch {
    return null;
  }
}

/** The places in a UK list these words name: by name, or as the first word of
 *  a UK place named "X upon Y" or "X on Y" (2.1, 4). */
function namedBy(list: readonly PlaceCandidate[], key: string): PlaceCandidate[] {
  return list.filter((p) => {
    const n = keyOf(p.name);
    return n === key || n.startsWith(`${key} upon `) || n.startsWith(`${key} on `) || n.startsWith(`${key}-upon-`) || n.startsWith(`${key}-on-`);
  });
}

// ── Nominatim ────────────────────────────────────────────────────────────────

/** One jsonv2 answer. jsonv2 calls the OSM class `category` (plain json calls
 *  it `class`). */
type NominatimResult = {
  category?: string;
  type?: string;
  addresstype?: string;
  importance?: number;
  lat?: string;
  lon?: string;
  name?: string;
  address?: Record<string, string>;
  extratags?: Record<string, string> | null;
  namedetails?: Record<string, string> | null;
  geojson?: { type?: string; coordinates?: unknown };
};

const MINOR_TYPES = new Set(["isolated_dwelling", "farm", "croft", "plot", "house", "national_park", "protected_area"]);
/** Worldwide, only a place somebody would mean by the word ("grief" is not
 *  Good Grief, Idaho). Nominatim's `importance` runs 0 to 1. */
const WORLD_MIN_IMPORTANCE = 0.3;

function kindOf(r: NominatimResult, uk: boolean): PlaceKind | null {
  const cls = r.category;
  const at = r.addresstype ?? r.type ?? "";
  const capital = r.extratags?.capital === "yes" || r.extratags?.capital === "2";
  if (MINOR_TYPES.has(r.type ?? "") || MINOR_TYPES.has(at)) return "locality";
  switch (at) {
    case "country":
      return "country";
    case "state":
      return uk ? "nation" : "county";
    // Middlesex, Yorkshire and Westmorland are "traditional"; the ceremonial
    // counties (North Yorkshire) "ceremonial".
    case "county":
    case "traditional":
    case "ceremonial":
    case "state_district":
    case "province":
    case "region":
    case "statistical": // England's regions: "South West England"
      return "county";
    case "city":
      return capital ? "capital" : "city";
    case "city_district":
    case "borough":
    case "municipality":
    case "district":
      return cls === "boundary" ? "council" : "suburb";
    case "town":
      return "town";
    case "suburb":
    case "quarter":
    case "neighbourhood":
      return "suburb";
    case "village":
      return "village";
    case "hamlet":
      return "hamlet";
    case "island":
    case "archipelago":
      return "island";
    case "locality":
      return "locality";
    default:
      return cls === "place" || cls === "boundary" ? "locality" : null;
  }
}

const shapeBytes = (s: PlaceShape) => JSON.stringify(s).length;

/** Every other vertex of each ring, keeping a ring closed and at least four points. */
function thin(s: PlaceShape): PlaceShape {
  const ring = (r: [number, number][]) => (r.length <= 8 ? r : [...r.filter((_, i) => i % 2 === 0 && i < r.length - 1), r[r.length - 1]!]);
  return s.type === "Polygon"
    ? { type: "Polygon", coordinates: s.coordinates.map(ring) }
    : { type: "MultiPolygon", coordinates: s.coordinates.map((p) => p.map(ring)) };
}

/** A boundary shape under SHAPE_MAX_BYTES, coordinates to 4 decimal places (about 10 m). */
export function simplifyShape(raw: unknown): PlaceShape | undefined {
  const g = raw as { type?: string; coordinates?: unknown } | null;
  if (!g || (g.type !== "Polygon" && g.type !== "MultiPolygon") || !Array.isArray(g.coordinates)) return undefined;
  const r4 = (n: number) => Math.round(n * 1e4) / 1e4;
  const ring = (r: [number, number][]) => r.map(([x, y]) => [r4(x), r4(y)] as [number, number]);
  let s: PlaceShape =
    g.type === "Polygon"
      ? { type: "Polygon", coordinates: (g.coordinates as [number, number][][]).map(ring) }
      : { type: "MultiPolygon", coordinates: (g.coordinates as [number, number][][][]).map((p) => p.map(ring)) };
  for (let i = 0; i < 20 && shapeBytes(s) > SHAPE_MAX_BYTES; i++) s = thin(s);
  return shapeBytes(s) > SHAPE_MAX_BYTES ? undefined : s;
}

const STRIP = /^(the )?(london borough of|royal borough of)\s+/i;

/** Nominatim's jsonv2 answers as candidates: places and boundaries only, never
 *  a station, school or business. */
export function parseNominatim(data: unknown, world: boolean): PlaceCandidate[] {
  if (!Array.isArray(data)) return [];
  return (data as NominatimResult[]).flatMap((r): PlaceCandidate[] => {
    const cls = r.category;
    if (cls !== "place" && cls !== "boundary") return [];
    if (cls === "boundary" && r.type !== "administrative" && r.type !== "historic" && r.type !== "ceremonial" && r.type !== "traditional" && r.type !== "statistical") return [];
    const uk = (r.address?.country_code ?? "").toLowerCase() === "gb";
    const kind = kindOf(r, uk);
    if (!kind) return [];
    if (world && !uk && (kind === "locality" || (typeof r.importance === "number" && r.importance < WORLD_MIN_IMPORTANCE))) return [];
    const lat = Number(r.lat);
    const lng = Number(r.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return [];
    const name = (r.name ?? r.namedetails?.name ?? "").trim();
    if (!name) return [];
    const english = (r.namedetails?.["name:en"] ?? name).replace(STRIP, "").replace(/^Greater London$/, "London").trim();
    const a = r.address ?? {};
    // The county or area the line may name it by (2.1, 6): the nearest level up
    // that does not repeat its own name ("Perth and Kinross" is passed over for
    // Scotland, "Kensington and Chelsea" for London).
    const levels = kind === "suburb" ? [a.city_district, a.borough, a.city, a.county, a.state_district] : [a.county, a.state_district, uk && kind !== "nation" ? a.state : undefined];
    const own = keyOf(english);
    const county = levels.map((l) => l?.replace(STRIP, "").trim()).find((l): l is string => !!l && !keyOf(l).includes(own));
    const population = Number(r.extratags?.population);
    const shape = simplifyShape(r.geojson);
    // Its other names, which a visitor may type ("Caerdydd", "Ynys Môn"): the
    // answer is in English, the local and Welsh or Gaelic names are not. Never
    // alt_name: Bellisk, County Antrim is also "Waterford".
    const nd = r.namedetails ?? {};
    const aliases = [nd.name, nd["name:cy"], nd["name:gd"]]
      .map((n) => n?.trim())
      .filter((n, i, all): n is string => !!n && keyOf(n) !== keyOf(name) && keyOf(n) !== keyOf(english) && all.findIndex((m) => m && keyOf(m) === keyOf(n)) === i);
    const nation = uk && a.state && /^(england|wales|scotland|northern ireland)$/i.test(a.state) ? a.state : undefined;
    return [
      {
        name,
        english,
        kind,
        uk,
        country: a.country ?? (uk ? "United Kingdom" : ""),
        centre: { lat, lng },
        ...(county ? { county } : {}),
        ...(nation ? { nation } : {}),
        ...(aliases.length > 0 ? { aliases } : {}),
        ...(Number.isFinite(population) && population > 0 ? { population } : {}),
        ...(shape ? { shape } : {}),
      },
    ];
  });
}

class LookupFailed extends Error {}

/** The geocoder search a lookup sends: UK only, or the world. */
export function nominatimSearchUrl(words: string, uk: boolean): string {
  return (
    `${directoryNominatimUrl()}/search?q=${encodeURIComponent(words)}&format=jsonv2&limit=10&addressdetails=1&extratags=1` +
    `&namedetails=1&polygon_geojson=1&polygon_threshold=0.0005&accept-language=en${uk ? "&countrycodes=gb" : ""}`
  );
}

/** One geocoder call, inside the deadline. A call that would start after it
 *  is never made; a non-answer throws. */
async function callNominatim(words: string, uk: boolean, deadline: number): Promise<PlaceCandidate[]> {
  const url = nominatimSearchUrl(words, uk);
  const left = () => deadline - Date.now();
  if (left() <= 0) throw new LookupFailed("deadline");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      underNominatimLimit(async () => {
        if (left() <= 0) throw new LookupFailed("deadline");
        return fetch(url, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(Math.max(1, left())) });
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new LookupFailed("deadline")), Math.max(1, left()));
      }),
    ]);
    if (!res.ok) throw new LookupFailed(`HTTP ${res.status}`);
    return parseNominatim(await res.json(), !uk);
  } catch (e) {
    throw e instanceof LookupFailed ? e : new LookupFailed(String(e));
  } finally {
    clearTimeout(timer);
  }
}

// ── The stored places ────────────────────────────────────────────────────────

async function readStored(keys: string[]): Promise<Map<string, PlaceCandidate[]>> {
  const out = new Map<string, PlaceCandidate[]>();
  if (keys.length === 0) return out;
  try {
    const rows = await db.select({ key: directoryPlaces.key, answers: directoryPlaces.answers }).from(directoryPlaces).where(inArray(directoryPlaces.key, keys));
    for (const r of rows) out.set(r.key, r.answers as PlaceCandidate[]);
  } catch (err) {
    console.warn("[directory-places] the stored places could not be read; asking the geocoder.", err);
  }
  return out;
}

function touch(key: string): void {
  void db
    .update(directoryPlaces)
    .set({ hits: sql`${directoryPlaces.hits} + 1`, lastUsedAt: sql`now()` })
    .where(eq(directoryPlaces.key, key))
    .catch(() => undefined);
}

async function store(key: string, answers: PlaceCandidate[]): Promise<void> {
  try {
    const pinned = knownArea(key) != null;
    await db
      .insert(directoryPlaces)
      .values({ key, answers, pinned, hits: 1 })
      .onConflictDoUpdate({ target: directoryPlaces.key, set: { answers, lastUsedAt: sql`now()`, ...(pinned ? { pinned: true } : {}) } });
    if (!pinned) {
      // Least used first, past the cap; a pinned area is never evicted.
      const keep = db
        .select({ key: directoryPlaces.key })
        .from(directoryPlaces)
        .where(eq(directoryPlaces.pinned, false))
        .orderBy(sql`${directoryPlaces.lastUsedAt} desc`)
        .limit(STORED_PLACES_CAP);
      await db.delete(directoryPlaces).where(and(eq(directoryPlaces.pinned, false), notInArray(directoryPlaces.key, keep)));
    }
  } catch (err) {
    console.warn("[directory-places] a place answer could not be stored.", err);
  }
}

// ── The lookup ───────────────────────────────────────────────────────────────

export type PlaceFound = {
  status: "found";
  chosen: PlaceCandidate;
  /** The chosen place as the line, the pin and "Other places called …" name it. */
  lineName: string;
  /** The rest, under "Other places called …" (2.1, 5), each with its line name and choice key. */
  others: { place: PlaceCandidate; lineName: string; key: string }[];
  /** The words that named the place, and the words that came with it. */
  placeWords: string[];
  rest: string[];
};
export type PlaceLookup = PlaceFound | { status: "none" } | { status: "down" };

/** The address of one answer among others, for "Other places called …". */
export function placeChoiceKey(p: PlaceCandidate): string {
  return keyOf([englishName(p), p.county ?? "", p.country].join(" ")).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

type Candidate = { key: string; words: string[]; whole: boolean };

/** The candidate word sets, in the order they are tried. */
function candidatesOf(words: string[]): Candidate[] {
  const sets = [words, ...(words.length >= 2 ? [words.slice(-1), words.slice(0, 1), words.slice(-2)] : [])];
  const seen = new Set<string>();
  return sets.flatMap((w, i) => {
    const key = w.join(" ");
    if (!key || seen.has(key)) return [];
    seen.add(key);
    return [{ key, words: w, whole: i === 0 }];
  });
}

const KIND_RANK: PlaceKind[] = ["country", "nation", "county", "capital", "city", "council", "town", "island", "suburb", "village", "hamlet", "locality"];
const bigger = (a: PlaceKind | null, b: PlaceKind | null) => (a == null ? b : b == null ? a : KIND_RANK.indexOf(a) <= KIND_RANK.indexOf(b) ? a : b);

/** What the free lists say these words are: a known area, or the biggest kind
 *  of UK place postcodes.io names by them. */
function knownKind(key: string, list: readonly PlaceCandidate[] | null): PlaceKind | null {
  const area = knownArea(key);
  const fromList = (list ? namedBy(list, key) : []).reduce<PlaceKind | null>((k, p) => bigger(k, p.kind), null);
  return bigger(area, fromList);
}

const isLoopback = (ip: string) => ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1" || ip === "unknown";

/** The known areas whose name these words begin before "upon" or "on"
 *  (2.1, 4): "kingston upon thames" for "kingston". */
function uponAreas(key: string): string[] {
  return knownAreas()
    .map(([k]) => k)
    .filter((k) => k.startsWith(`${key} upon `) || k.startsWith(`${key} on `));
}

/**
 * Look up the place a query names (2.4). `choose` is a choice key from "Other
 * places called …": that answer instead of the ranking's first. Only answers
 * that name the words count (2.1): the geocoder's guess at "sex" is no place.
 * `refresh` asks the geocoder again and overwrites what is stored (the warm-up
 * script's `--refresh`). `storedOnly` never asks anyone: a place not stored is
 * no place (the place pages' list, which must cost a visitor no geocoder call).
 */
export async function lookupPlace(
  q: string,
  opts: { ip: string; staff?: boolean; choose?: string | null; refresh?: boolean; storedOnly?: boolean } = { ip: "unknown" },
): Promise<PlaceLookup> {
  // "The Wirral" is asked as "wirral": the geocoder finds no place by the article.
  const typed = searchWords(q);
  const words = typed[0] === "the" && typed.length > 1 ? typed.slice(1) : typed;
  if (words.length === 0) return { status: "none" };
  const deadline = Date.now() + PLACE_DEADLINE_MS;
  const cands = candidatesOf(words);
  const uponKeys = new Map(cands.map((c) => [c.key, uponAreas(c.key)]));
  const stored = opts.refresh ? new Map<string, PlaceCandidate[]>() : await readStored([...cands.map((c) => c.key), ...[...uponKeys.values()].flat()]);
  const lists = new Map<string, PlaceCandidate[] | null>();
  if (!opts.storedOnly) await Promise.all(cands.filter((c) => !stored.has(c.key)).map(async (c) => lists.set(c.key, await ukPlaceList(c.key, deadline))));
  const anySubKnown = cands.some((c) => !c.whole && knownKind(c.key, lists.get(c.key) ?? null) != null);

  let calls = 0;
  let counted = false;
  /** Ask the geocoder (true: a UK call; false: a world call), within the
   *  visitor's limit, the call budget and the deadline. Null: down. */
  const ask = async (key: string, plan: boolean[]): Promise<PlaceCandidate[] | null> => {
    if (!counted) {
      counted = true;
      const exempt = opts.staff === true || isLoopback(opts.ip);
      if (!exempt && !(await consume(`directory-place:${opts.ip}`, PLACE_LOOKUPS_PER_VISITOR.limit, PLACE_LOOKUPS_PER_VISITOR.windowSeconds))) return null;
    }
    const answers: PlaceCandidate[] = [];
    try {
      for (const uk of plan) {
        if (calls >= MAX_GEOCODER_CALLS) throw new LookupFailed("calls");
        calls++;
        answers.push(...(await callNominatim(key, uk, deadline)));
      }
    } catch {
      return null;
    }
    if (answers.length > 0) await store(key, answers);
    return answers;
  };

  for (const c of cands) {
    let answers = stored.get(c.key);
    if (answers) touch(c.key);
    else {
      if (opts.storedOnly) continue;
      const until = noPlace.get(c.key);
      if (until && until > Date.now() && !opts.refresh) continue;
      const kind = knownKind(c.key, lists.get(c.key) ?? null);
      const plan: boolean[] = []; // true: a UK call; false: a world call
      if (kind === "country") plan.push(false);
      else if (kind === "village" || kind === "hamlet" || kind === "locality") plan.push(false);
      else if (kind) {
        plan.push(true);
        if (c.whole && (kind === "city" || kind === "town" || kind === "suburb")) plan.push(false);
      } else if (c.whole) {
        plan.push(true);
        if (!anySubKnown) plan.push(false);
      }
      if (plan.length === 0) continue;
      const got = await ask(c.key, plan);
      if (got == null) return { status: "down" };
      answers = got;
    }
    const exact = answers.filter((p) => placeNamedBy(p, c.words));
    const named = exact.length > 0 ? exact : answers.filter((p) => placeNamedBy(p, c.words, true));
    // "Kingston" is also Kingston upon Thames, which the geocoder may not
    // give for the one word: its own stored answer, else one UK call when the
    // budget allows (a missed one is no outage).
    for (const k of uponKeys.get(c.key) ?? []) {
      const own = k.split(" ");
      if (named.some((p) => placeNamedBy(p, own))) continue;
      let more = stored.get(k);
      if (more) touch(k);
      else if (!opts.storedOnly && calls < MAX_GEOCODER_CALLS && Date.now() < deadline) more = (await ask(k, [true])) ?? undefined;
      named.push(...(more ?? []).filter((p) => placeNamedBy(p, own)));
    }
    if (named.length === 0) {
      if (!stored.has(c.key)) {
        noPlace.set(c.key, Date.now() + NO_PLACE_MS);
        if (noPlace.size > 10_000) noPlace.clear();
      }
      continue;
    }
    return found(c, words, named, opts.choose ?? null, deadline, opts.storedOnly === true);
  }
  return { status: "none" };
}

/** The ranking, its namesakes from postcodes.io, and the names the page uses. */
async function found(c: Candidate, words: string[], answers: PlaceCandidate[], choose: string | null, deadline: number, storedOnly = false): Promise<PlaceFound> {
  const area = knownArea(c.key);
  // A known area's own boundary takes the list's kind: Greater London is a
  // city here, not a region. A point of its name (Hackney the suburb) keeps
  // its own, and the ranking makes it one answer with the area.
  const tuned = answers.map((p) => (area && p.shape && (keyOf(englishName(p)) === c.key || keyOf(p.name) === c.key || keyOf(p.name) === `greater ${c.key}`) ? { ...p, kind: area } : p));
  const ranked = rankPlaces(c.key, tuned);
  let chosen = ranked[0]!;
  // Other UK places of the chosen place's own name, which the geocoder may
  // not have returned ("Denton Manchester" names one Denton of three).
  const own = keyOf(englishName(chosen));
  const namesakes = chosen.uk && !storedOnly
    ? ((await ukPlaceList(own, deadline + 1000)) ?? []).filter(
        (n) => keyOf(n.name) === own && !ranked.some((r) => r.uk && keyOf(englishName(r)) === own && milesApart(r.centre, n.centre) < 5),
      )
    : [];
  const all = rankPlaces(c.key, [...ranked, ...namesakes]);
  if (choose) chosen = all.find((p) => placeChoiceKey(p) === choose) ?? chosen;
  const others = otherPlaces(chosen, all);
  const named = [chosen, ...others];
  return {
    status: "found",
    chosen,
    lineName: placeLineName(chosen, named),
    others: others.map((p) => ({ place: p, lineName: placeLineName(p, named), key: placeChoiceKey(p) })),
    placeWords: c.words,
    rest: words.filter((w) => !c.words.includes(w)),
  };
}

/** Is this a place by what costs nothing to ask: a known area, a stored
 *  answer, or postcodes.io's UK list? ("London N5": London is dropped.) */
export async function isPlaceWords(words: string[]): Promise<boolean> {
  const key = words.join(" ");
  if (!key) return false;
  if (knownArea(key)) return true;
  if (((await readStored([key])).get(key) ?? []).some((p) => placeNamedBy(p, words))) return true;
  const list = await ukPlaceList(key);
  return !!list && namedBy(list, key).length > 0;
}

// ── Postcodes ────────────────────────────────────────────────────────────────

const postcodeCache = new Map<string, { lat: number; lng: number }>();

export type PostcodeLookup = { status: "found"; centre: { lat: number; lng: number } } | { status: "unknown" } | { status: "down" };

/**
 * A UK postcode or district through the directory's postcodes.io (2.5): its
 * centre, "unknown" when postcodes.io says there is no such postcode, "down"
 * when it does not answer. Never "unknown" for an outage: that blames the
 * visitor.
 */
export async function lookupPostcode(postcode: string): Promise<PostcodeLookup> {
  const pc = postcode.toUpperCase().replace(/\s+/g, " ").trim();
  const hit = postcodeCache.get(pc);
  if (hit) return { status: "found", centre: hit };
  const path = pc.includes(" ") ? `postcodes/${encodeURIComponent(pc.replace(" ", ""))}` : `outcodes/${encodeURIComponent(pc)}`;
  try {
    const res = await fetch(`${directoryPostcodesUrl()}/${path}`, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(PLACE_DEADLINE_MS) });
    if (res.status === 404) return { status: "unknown" };
    if (!res.ok) return { status: "down" };
    const body = (await res.json()) as { result?: { latitude?: number | null; longitude?: number | null } };
    const lat = body.result?.latitude;
    const lng = body.result?.longitude;
    if (typeof lat !== "number" || typeof lng !== "number") return { status: "unknown" };
    if (postcodeCache.size > 5000) postcodeCache.clear();
    postcodeCache.set(pc, { lat, lng });
    return { status: "found", centre: { lat, lng } };
  } catch {
    return { status: "down" };
  }
}

const postcodePrefixCache = new Map<string, { at: number; list: string[] }>();

/**
 * Postcodes that start with what was typed (the suggestions, 1.5), from the
 * directory's postcodes.io; at most 3. Null when postcodes.io did not answer.
 * Cached by prefix for a day, as the place list is.
 */
export async function postcodesStartingWith(prefix: string): Promise<string[] | null> {
  const key = prefix.toUpperCase().replace(/\s+/g, "");
  if (key.length < 2) return [];
  const hit = postcodePrefixCache.get(key);
  if (hit && Date.now() - hit.at < UK_LIST_MS) return hit.list;
  try {
    const res = await fetch(`${directoryPostcodesUrl()}/postcodes/${encodeURIComponent(key)}/autocomplete?limit=3`, {
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(2000),
    });
    if (res.status === 404) return [];
    if (!res.ok) return null;
    const body = (await res.json()) as { result?: string[] | null };
    const list = (body.result ?? []).filter((s): s is string => typeof s === "string").slice(0, 3);
    if (postcodePrefixCache.size > 5000) postcodePrefixCache.clear();
    postcodePrefixCache.set(key, { at: Date.now(), list });
    return list;
  } catch {
    return null;
  }
}

/** Which of these keys hold a stored answer (the warm-up script's dry run). */
export async function storedPlaceKeys(keys: string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  // Keys only: the answers hold boundaries, and this is asked on page views.
  const rows = await db.select({ key: directoryPlaces.key }).from(directoryPlaces).where(inArray(directoryPlaces.key, keys));
  return new Set(rows.map((r) => r.key));
}

/** Tests only: forget what this process remembers. */
export function resetDirectoryPlacesForTests(): void {
  noPlace.clear();
  ukListCache.clear();
  postcodeCache.clear();
  postcodePrefixCache.clear();
}

