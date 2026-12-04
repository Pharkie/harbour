import { and, eq, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { geocodeCache, geocodeRateGate } from "../db/schema/index.js";
import { env } from "../lib/env.js";
import { ORG_ADMIN_HOST } from "../lib/org.js";
import { placeFromNominatimAddress, placeFromPostcodesIo, regionFromNominatimAddress, regionFromPostcodesIo, UNPLACED, type PlacedIn } from "../lib/placed-country.js";

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * EVERY GEOCODER CALL HARBOUR MAKES GOES THROUGH THIS FILE.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * Two providers, one chokepoint, because the rules that matter are rules about
 * TRAFFIC and traffic cannot be governed from five call sites.
 *
 * 🛑 NOMINATIM'S USAGE POLICY IS A CONDITION OF USE, NOT ADVICE.
 * https://operations.osmfoundation.org/policies/nominatim/ requires "an absolute
 * maximum of 1 request per second", an identifying User-Agent, and that
 * "results must be cached on your side". Break it and the endpoint answers 429
 * to the Society's User-Agent for the best part of an hour, taking the live
 * directory's location search with it.
 *
 * THE THREE MECHANISMS HERE, and what each is for:
 *
 *  1. `geocode_cache` — a persistent answer store, hits AND definite misses.
 *     The misses matter as much: without them an unplaceable town is re-asked
 *     every single time its owner saves their profile.
 *  2. A box-wide 1-per-second gate on live Nominatim calls. Nominatim only
 *     — postcodes.io publishes no such limit, and throttling it would serialise
 *     the public directory's postcode search behind a global queue for no
 *     reason.
 *  3. A failure NEVER throws and NEVER writes a negative row. A member whose
 *     address could not be geocoded is simply not on the map; a save must not
 *     fail because OSM is having a bad minute, and a bad minute must not be
 *     remembered as fact.
 */

export type Point = { lat: number; lng: number };

export type GeocodeSource =
  /** Answered from `geocode_cache`. No network call was made. */
  | "cache"
  /** The provider answered just now — either a point, or a definite "nowhere". */
  | "live"
  /** Nobody answered: 429, 5xx, a timeout or a dead socket. Nothing was cached. */
  | "unavailable"
  /** There was nothing to look up (an empty query). Nobody was asked. */
  | "skipped";

/** What a lookup did, not merely what it found. The `point` is what callers
 *  want; `source` is what the tests need in order to prove the cache is real
 *  rather than assume it (a passing test that never counted a request proves
 *  only that the code ran). */
export type GeocodeAnswer = {
  point: Point | null;
  source: GeocodeSource;
  /** What the provider called the place. Null on a miss, and on an older cache
   *  row that has none. Nothing branches on it. */
  displayName: string | null;
  /** The country the provider placed the answer in (canonical English name),
   *  and for the UK its nation — what `members.placed_country/_nation` are
   *  derived from. Null on a miss, on "unavailable", and on an older cache row
   *  that has none (see `rederive`). */
  country: string | null;
  nation: string | null;
  /** The region below the country, as the provider said: what
   *  `members.placed_region` is derived from. Null where it did not say. */
  region: string | null;
};

/** Options a lookup takes. */
export type GeocodeOptions = {
  /**
   * Ask the provider again when the cache holds a HIT that carries no country,
   * or no region (a row from before the cache kept one, or a place with none:
   * a backfill re-asks those, which costs a request and changes nothing).
   * Off by default: an ordinary lookup wants coordinates and the cache has them.
   * The placed-country backfill turns it on, so a member is re-derived from a row
   * Harbour already holds where it can be, and re-asked only where it cannot.
   */
  rederive?: boolean;
  /**
   * Ask the provider again when the cache holds a definite MISS. Off by
   * default — the cached miss is the whole point of caching misses (an
   * unplaceable town is otherwise re-asked on every profile save). On for the
   * office's Retry on the "Addresses that could not be placed" report, which asks
   * whether the provider knows it NOW (postcodes go live monthly, Nominatim
   * learns places). A hit is still a hit; and if the provider then fails to
   * answer, the cached miss stands rather than being forgotten.
   */
  retryMiss?: boolean;
};

/** Provider keys, which are also half of the cache's primary key. Literals in
 *  one place: "sw1a 1aa" means an exact centroid to one of these and something
 *  much vaguer to the other, and the two answers must never collide. */
export const NOMINATIM = "nominatim";
export const POSTCODES_IO = "postcodes.io";
/** Nominatim's /reverse — a point in, a place out. Its own provider key because
 *  its query is "lat,lng", which must never collide with a town of that name. */
export const NOMINATIM_REVERSE = "nominatim-reverse";

/**
 * The base URL for Nominatim, overridable with `NOMINATIM_BASE_URL`. Default is
 * the real service. The override lets a test run point at a host that does not
 * answer and PROVE the suite does not need OpenStreetMap; playwright.config.ts
 * sets it for the server it starts.
 */
export function nominatimBaseUrl(): string {
  return (env("NOMINATIM_BASE_URL") ?? "https://nominatim.openstreetmap.org").replace(/\/+$/, "");
}

/**
 * The base URL for postcodes.io, overridable with `POSTCODES_IO_BASE_URL`.
 *
 * Default is the real service. A gate a third party can fail is not a gate,
 * whether it fails by refusing us or by being down, so `playwright.config.ts`
 * points the suite at a dead socket and the address specs PROVE they run out of
 * `geocode_cache` (seeded by `seed-geocode-cache.ts`).
 *
 * 🛑 THIS IS THE SERVER'S PATH ONLY. The type-ahead in `src/lib/postcode-lookup.ts`
 * runs in the READER'S browser and keeps its literal host: it is the request the
 * privacy policy describes as "your browser sends what you have typed", and it
 * is not what a gate makes from the machine it runs on.
 */
export function postcodesIoBaseUrl(): string {
  return (env("POSTCODES_IO_BASE_URL") ?? "https://api.postcodes.io").replace(/\/+$/, "");
}

/**
 * The cache key: lower-cased, whitespace collapsed, trimmed.
 *
 * Exported and used on BOTH sides of every read and write. A key normalised one
 * way going in and another coming out is a cache that never hits, costs a
 * write per lookup, and looks from the outside exactly like a cache that works.
 */
export function cacheKey(query: string): string {
  return query.trim().replace(/\s+/g, " ").toLowerCase();
}

// ── the rate limit ───────────────────────────────────────────────────────────

/** Nominatim's published ceiling, and the number the policy uses. */
export const NOMINATIM_DEFAULT_INTERVAL_MS = 1000;

/**
 * How far apart live Nominatim requests are spaced, in milliseconds.
 *
 * `NOMINATIM_MIN_INTERVAL_MS` overrides it, and pairs with `NOMINATIM_BASE_URL`:
 * point Harbour at a Nominatim of your own and its rate is yours to set. Against
 * the public OSM endpoint the default is the policy, and lowering it is a
 * misconfiguration — the endpoint answers 429 and stops answering anything else
 * for the best part of an hour.
 *
 * The suite sets it to 0 (tests/setup.ts): every geocoder call there is stubbed
 * or cached, and a one-second gate inside hooks that time out at ten is a false
 * failure waiting for a busy machine. The tests that mean to exercise the
 * spacing set it back.
 */
function nominatimIntervalMs(): number {
  const raw = env("NOMINATIM_MIN_INTERVAL_MS");
  const ms = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(ms) && ms >= 0 ? ms : NOMINATIM_DEFAULT_INTERVAL_MS;
}

/** The next instant a Nominatim request may leave this PROCESS. The fallback
 *  clock: correct on its own only where the database cannot be reached, which
 *  is the one case `claimSharedSlot` below hands back to it. */
let nominatimNextSlot = 0;

/** The provider this box has one clock for. `postcodes.io` publishes no ceiling
 *  and is deliberately not gated, so there is exactly one row. */
const NOMINATIM_GATE = "nominatim";

/**
 * Claim the next slot from the clock the whole BOX shares, and answer when it
 * falls. Null when the database could not answer — see `nominatimSlot`.
 *
 * 🛑 ONE UPSERT, AND THE ROW LOCK IS THE SERIALISER. Two processes claiming at
 * once cannot be handed the same instant: the second statement blocks on the
 * first's row lock, and `greatest(now(), next_slot_at)` is then read AFTER the
 * first has committed its bump. The value returned is the slot the caller may
 * NOT use — the one it has just reserved for whoever comes next — so its own
 * slot is that value less one interval, which is what the arithmetic below
 * takes out again.
 *
 * The claim is not given back on a failed request: a request that 429s still
 * left the building, and a throttled minute is the moment to be slower.
 */
async function claimSharedSlot(intervalMs: number): Promise<number | null> {
  // 🛑 THE `::int` IS LOAD-BEARING. postgres.js sends parameters untyped, so
  // Postgres cannot infer one used only in arithmetic — `$1 * interval '1
  // millisecond'` is "could not determine data type of parameter $1", and the
  // whole statement fails. It fails SILENTLY, because `claimSharedSlot` degrades
  // to the in-process clock and every single-process test goes on passing: the
  // cross-process test is the only thing that can see it.
  const step = sql`${intervalMs}::int * interval '1 millisecond'`;
  try {
    const [row] = await db
      .insert(geocodeRateGate)
      .values({ provider: NOMINATIM_GATE, nextSlotAt: sql`now() + ${step}` })
      .onConflictDoUpdate({
        target: geocodeRateGate.provider,
        set: { nextSlotAt: sql`greatest(now(), ${geocodeRateGate.nextSlotAt}) + ${step}` },
      })
      .returning({ nextSlotAt: geocodeRateGate.nextSlotAt });
    if (!row) return null;
    return new Date(row.nextSlotAt).getTime() - intervalMs;
  } catch (err) {
    // A database that cannot be reached must not take geocoding down with it —
    // the same rule `readCache` keeps. The caller falls back to this process's own
    // clock, which is correct for a box running one process.
    console.warn("[geocode] the shared Nominatim gate could not be claimed — falling back to this process's own clock.", err);
    return null;
  }
}

/**
 * Wait for the next Nominatim slot, and claim it.
 *
 * A timestamp rather than a queue of promises: each caller reserves the later
 * of "now" and "the slot after the last one claimed", so concurrent callers
 * space themselves out without any of them having to know about the others.
 *
 * 🛑 THE TIMESTAMP LIVES IN THE DATABASE, BECAUSE THE LIMIT IS PER USER-AGENT
 * AND A MODULE VARIABLE IS PER PROCESS. A script run with `docker compose exec`
 * (`scripts/migrate/geocode-members.ts`) is a second bun process with the same
 * User-Agent and endpoint; with a per-process clock, a backfill running while a
 * member saves a town is two requests a second, and a 429 that silences OSM for
 * this box for the best part of an hour.
 *
 * The in-process clock is still bumped, so a database that cannot answer still
 * leaves a per-process gate.
 *
 * At an interval of zero there is nothing to space and no round trip is made —
 * that is the suite (tests/setup.ts), where every geocoder call is stubbed or
 * cached.
 */
async function nominatimSlot(): Promise<void> {
  const intervalMs = nominatimIntervalMs();
  const now = Date.now();
  const mine = Math.max(now, nominatimNextSlot);
  nominatimNextSlot = mine + intervalMs;
  if (intervalMs <= 0) return;
  const at = (await claimSharedSlot(intervalMs)) ?? mine;
  const wait = at - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}

// ── the cache ────────────────────────────────────────────────────────────────

/**
 * Read one answer back. `undefined` means "not cached" — distinct from a cached
 * row whose point is null, which means "asked, and the answer was nowhere".
 *
 * A database that cannot be reached must not take geocoding down with it, so a
 * failed read degrades to a live lookup rather than throwing. Deployments run
 * this on the same box as Postgres, so in practice a failure here means the app
 * has larger problems than a map pin.
 */
async function readCache(provider: string, key: string): Promise<GeocodeAnswer | undefined> {
  try {
    const [row] = await db
      .select({ lat: geocodeCache.lat, lng: geocodeCache.lng, displayName: geocodeCache.displayName, country: geocodeCache.country, nation: geocodeCache.nation, region: geocodeCache.region })
      .from(geocodeCache)
      .where(and(eq(geocodeCache.provider, provider), eq(geocodeCache.query, key)))
      .limit(1);
    if (!row) return undefined;
    const point = row.lat !== null && row.lng !== null ? { lat: row.lat, lng: row.lng } : null;
    return { point, source: "cache", displayName: row.displayName ?? null, country: row.country ?? null, nation: row.nation ?? null, region: row.region ?? null };
  } catch (err) {
    console.warn(`[geocode] cache read failed for ${provider}:${key} — falling back to a live lookup.`, err);
    return undefined;
  }
}

/**
 * Record an answer. Called for a hit AND for a definite miss; never for a
 * provider that failed to answer.
 *
 * Upsert rather than insert because two requests can miss the cache and race to
 * fill it — the second one refreshing `fetched_at` is the correct outcome, and
 * a unique-violation thrown into a member's profile save is not.
 */
async function writeCache(provider: string, key: string, point: Point | null, displayName: string | null, placed: PlacedIn, region: string | null): Promise<void> {
  try {
    await db
      .insert(geocodeCache)
      .values({ provider, query: key, lat: point?.lat ?? null, lng: point?.lng ?? null, displayName, country: placed.country, nation: placed.nation, region })
      .onConflictDoUpdate({
        target: [geocodeCache.provider, geocodeCache.query],
        set: { lat: point?.lat ?? null, lng: point?.lng ?? null, displayName, country: placed.country, nation: placed.nation, region, fetchedAt: new Date() },
      });
  } catch (err) {
    console.warn(`[geocode] cache write failed for ${provider}:${key} — the answer stands, it just wasn't kept.`, err);
  }
}

/** What one live lookup came back with. The three cases are not
 *  interchangeable: only the first two may be remembered. */
type LiveOutcome =
  /** The provider named a place — and said which country (and UK nation) it is in. */
  | { status: "hit"; point: Point; displayName: string | null; placed: PlacedIn; region: string | null }
  /** The provider answered, and knows nowhere by that name. Cacheable. */
  | { status: "miss" }
  /** Nobody answered — 429, 5xx, timeout, dead socket. NOT cacheable. */
  | { status: "unavailable" };

/**
 * The one path from a query to an answer: normalise, read the cache, and only
 * then go near the network.
 */
async function throughCache(provider: string, query: string, live: () => Promise<LiveOutcome>, opts: GeocodeOptions = {}): Promise<GeocodeAnswer> {
  const key = cacheKey(query);
  if (!key) return { point: null, source: "skipped", displayName: null, country: null, nation: null, region: null };

  const cached = await readCache(provider, key);
  // A hit with no country is a row from before the cache recorded one. Under
  // `rederive` that is the one shape worth asking about again; a negative entry
  // is still a negative entry, and a hit that already says where it is needs
  // no request. If the provider then fails to answer, the old row stands.
  const stale = cached?.point != null && (cached.country === null || cached.region === null) && opts.rederive === true;
  // A cached miss under `retryMiss` is the other shape worth asking about
  // again — see GeocodeOptions. Same fallback: no answer, the old row stands.
  const reask = cached != null && cached.point == null && opts.retryMiss === true;
  if (cached && !stale && !reask) return cached;

  const outcome = await live();
  if (outcome.status === "unavailable") return cached ?? { point: null, source: "unavailable", displayName: null, country: null, nation: null, region: null };

  const point = outcome.status === "hit" ? outcome.point : null;
  const displayName = outcome.status === "hit" ? outcome.displayName : null;
  const placed = outcome.status === "hit" ? outcome.placed : UNPLACED;
  const region = outcome.status === "hit" ? outcome.region : null;
  await writeCache(provider, key, point, displayName, placed, region);
  return { point, source: "live", displayName, country: placed.country, nation: placed.nation, region };
}

// ── the providers ────────────────────────────────────────────────────────────

/**
 * Nominatim, one result.
 *
 * The field names are read off a REAL captured response
 * (tests/fixtures/geocode/nominatim-athens-gr.json), because two of them are
 * easy to get wrong from memory and both are invisible in a hand-written
 * fixture: `lat`/`lon` arrive as STRINGS, and longitude is `lon` where the rest
 * of this codebase says `lng`.
 *
 * `addressdetails=1` adds the `address` block the placed country is read from
 * — `country_code` and `state` (tests/fixtures/geocode/nominatim-addr-*.json)
 * — and `accept-language=en` makes `display_name` legible to the office;
 * nothing branches on the name, and the code is language-free anyway.
 */
async function fetchNominatim(query: string): Promise<LiveOutcome> {
  const url = `${nominatimBaseUrl()}/search?q=${encodeURIComponent(query)}&format=json&limit=1&addressdetails=1&accept-language=en`;
  await nominatimSlot();
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": `Harbour/1.0 (https://${ORG_ADMIN_HOST})` },
      signal: AbortSignal.timeout(8000),
    });
    // 429 lands here, and this is the branch that matters: it must NOT be
    // remembered as "there is no such place". A throttled minute would
    // otherwise become a permanently unplaceable member.
    if (!res.ok) return { status: "unavailable" };
    const data = (await res.json()) as { lat?: string; lon?: string; display_name?: string; address?: unknown }[];
    const r = data[0];
    // An empty array is a real Nominatim answer, and a definite one.
    if (!r) return { status: "miss" };
    const lat = Number(r.lat);
    const lng = Number(r.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { status: "miss" };
    const placed = placeFromNominatimAddress(r.address);
    return {
      status: "hit",
      point: { lat, lng },
      displayName: typeof r.display_name === "string" ? r.display_name : null,
      placed,
      region: regionFromNominatimAddress(r.address, placed),
    };
  } catch {
    // A timeout or a dead socket. Same rule: no answer, nothing remembered.
    return { status: "unavailable" };
  }
}

/**
 * Nominatim's reverse lookup: which place is at this point.
 *
 * For ONE caller, the placed-country backfill: a member already on the map may
 * have been placed by a query the provider no longer answers the same way
 * ("Carrickmara co.clare, United Kingdom" once put a pin in County Clare and now
 * returns nothing). The pin is what the map shows, so the country the PIN is in
 * is the honest derivation. Shape read off
 * tests/fixtures/geocode/nominatim-reverse-carrickmara.json: ONE object, not an
 * array, with the same `address` block as /search; a point in the sea answers
 * 200 with `{"error": …}` and no address, which is a definite "nowhere".
 *
 * `zoom=10` asks for a city-district-sized answer — the country is the same at
 * any zoom, and a coarser answer is a smaller cache of places rather than of
 * streets.
 */
async function fetchNominatimReverse(lat: number, lng: number): Promise<LiveOutcome> {
  const url = `${nominatimBaseUrl()}/reverse?lat=${encodeURIComponent(String(lat))}&lon=${encodeURIComponent(String(lng))}&format=json&addressdetails=1&accept-language=en&zoom=10`;
  await nominatimSlot();
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": `Harbour/1.0 (https://${ORG_ADMIN_HOST})` },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return { status: "unavailable" };
    const r = (await res.json()) as { error?: unknown; display_name?: string; address?: unknown };
    if (!r || typeof r !== "object" || r.error !== undefined || !r.address) return { status: "miss" };
    const placed = placeFromNominatimAddress(r.address);
    if (!placed.country) return { status: "miss" };
    // The point asked about is the point recorded: the provider's own lat/lon
    // here is the matched DISTRICT's centre, which is nobody's address.
    return { status: "hit", point: { lat, lng }, displayName: typeof r.display_name === "string" ? r.display_name : null, placed, region: regionFromNominatimAddress(r.address, placed) };
  } catch {
    return { status: "unavailable" };
  }
}

/** The cache key for a reverse lookup: four decimals is ~11 m, which is the
 *  same place for every purpose this has. */
export function reverseKey(lat: number, lng: number): string {
  return `${lat.toFixed(4)},${lng.toFixed(4)}`;
}

/**
 * Which country (and UK nation) a point is in, through the cache and the rate
 * limit. See fetchNominatimReverse for why this exists at all.
 */
export async function reverseGeocodeDetailed(lat: number, lng: number, opts: GeocodeOptions = {}): Promise<GeocodeAnswer> {
  return throughCache(NOMINATIM_REVERSE, reverseKey(lat, lng), () => fetchNominatimReverse(lat, lng), opts);
}

/**
 * postcodes.io, full postcode or outward code.
 *
 * 🛑 A 404 IS AN ANSWER HERE, not an outage. A retired postcode (`N5 1AA`)
 * answers 404 with a body that still CONTAINS coordinates, under `terminated`,
 * so a parser that reached for numbers wherever it found them would place
 * somebody by a postcode that no longer exists. Checking the status first
 * stops it, and caching the 404 as a definite miss is right: a retired postcode
 * does not come back.
 */
async function fetchPostcodesIo(postcode: string): Promise<LiveOutcome> {
  const pc = postcode.trim();
  // A full postcode ends with an inward code (digit + two letters, e.g. "1AA")
  // → /postcodes/<pc>; anything shorter is an outward code / district.
  const compact = pc.replace(/\s+/g, "");
  const isFull = /\d[A-Za-z]{2}$/.test(compact);
  const base = postcodesIoBaseUrl();
  const url = isFull
    ? `${base}/postcodes/${encodeURIComponent(pc)}`
    : `${base}/outcodes/${encodeURIComponent(compact)}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (res.status === 404) return { status: "miss" };
    if (!res.ok) return { status: "unavailable" };
    const data = (await res.json()) as { result?: { latitude?: number; longitude?: number; admin_district?: unknown; country?: unknown; region?: unknown } };
    const r = data.result;
    if (!r || typeof r.latitude !== "number" || typeof r.longitude !== "number") return { status: "miss" };
    // `admin_district` is a plain string on a full-postcode response (verified
    // against tests/fixtures/geocode/postcodesio-sw1a1aa.json — "Westminster").
    // The outcode endpoint's shape has not been captured, so anything that is
    // not a string is recorded as no name rather than guessed at.
    //
    // `country` is the NATION — "England" on a full postcode, an ARRAY on an
    // outcode because a district can straddle a border; placeFromPostcodesIo
    // reads both shapes (lib/placed-country.ts).
    //
    // `region` names the English region on a full postcode ("London"); an
    // outcode answer has none, so an English district takes the region of the
    // full postcode nearest its centre.
    const placed = placeFromPostcodesIo(r.country, pc);
    const region = isFull ? regionFromPostcodesIo(r.region, placed) : placed.nation === "England" ? await nearestPostcodeRegion(r.latitude, r.longitude, placed) : null;
    return {
      status: "hit",
      point: { lat: r.latitude, lng: r.longitude },
      displayName: typeof r.admin_district === "string" ? r.admin_district : null,
      placed,
      region,
    };
  } catch {
    return { status: "unavailable" };
  }
}

/**
 * The English region of the full postcode nearest a point:
 * `GET /postcodes?lon=&lat=&limit=1`, which answers a LIST of postcodes (or a
 * null result where there is none nearby). For an outcode only, whose own
 * answer names no region; a district straddling two regions takes its
 * centre's. Null when nobody answered: the district still places, without a
 * region.
 */
async function nearestPostcodeRegion(lat: number, lng: number, placed: PlacedIn): Promise<string | null> {
  try {
    const res = await fetch(`${postcodesIoBaseUrl()}/postcodes?lon=${encodeURIComponent(String(lng))}&lat=${encodeURIComponent(String(lat))}&limit=1`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: { region?: unknown }[] | null };
    return regionFromPostcodesIo(data.result?.[0]?.region, placed);
  } catch {
    return null;
  }
}

// ── what the rest of Harbour calls ───────────────────────────────────────────

/**
 * Geocode a free-text location ("Aversa, Italy", "Athens, Greece", "Edinburgh")
 * to a centroid, through the cache and the rate limit.
 *
 * This is the fallback for members with no UK postcode — chiefly international
 * members — so the map and "near me" search are not UK-only. Prefer this over
 * `geocodeLocation` when you care whether the network was touched.
 */
export async function geocodeLocationDetailed(location: string, opts: GeocodeOptions = {}): Promise<GeocodeAnswer> {
  return throughCache(NOMINATIM, location, () => fetchNominatim(location.trim()), opts);
}

/**
 * Geocode a UK postcode — full ("SW1A 1AA") or just the outward code ("SW1A") —
 * through the cache. Not rate-limited: postcodes.io publishes no such ceiling,
 * and the public directory's postcode search would otherwise queue behind a
 * global one-per-second gate for no benefit to anyone.
 */
export async function geocodePostcodeDetailed(postcode: string, opts: GeocodeOptions = {}): Promise<GeocodeAnswer> {
  return throughCache(POSTCODES_IO, postcode, () => fetchPostcodesIo(postcode), opts);
}

/**
 * Just the point, which is what every caller in the app actually wants.
 *
 * Null covers all three of "nowhere by that name", "nobody answered" and
 * "nothing to look up": a member with no coordinates is simply not on the map.
 */
export async function geocodeLocation(location: string): Promise<Point | null> {
  return (await geocodeLocationDetailed(location)).point;
}

/** Just the point. See `geocodeLocation`. */
export async function geocodePostcode(postcode: string): Promise<Point | null> {
  return (await geocodePostcodeDetailed(postcode)).point;
}

/**
 * Run something under the Nominatim rate limit.
 *
 * Exported for the ONE other Nominatim caller — the directory search box's
 * place lookup in services/directory.ts, which keeps its own in-memory cache
 * (it is fed arbitrary public search text, which has no business becoming
 * unbounded rows in a table) but must share this gate.
 */
export async function underNominatimLimit<T>(run: () => Promise<T>): Promise<T> {
  await nominatimSlot();
  return run();
}

/**
 * Reset this PROCESS's limiter clock. Tests only — a spec that has just proved
 * the spacing must not make the next one wait for it.
 *
 * 🛑 IT LEAVES THE SHARED ROW ALONE, and that is what makes it the instrument
 * for the cross-process test: a fresh process is precisely a fresh module
 * variable beside a `geocode_rate_gate` row somebody else has already claimed
 * from. A spec that wants both clocks clear truncates the table, which
 * `resetDb()` does.
 */
export function resetNominatimLimiterForTests(): void {
  nominatimNextSlot = 0;
}
