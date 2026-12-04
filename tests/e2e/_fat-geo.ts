/**
 * THE GEOCODER AND THE POSTCODES.IO THAT FIND A THERAPIST'S E2E SUITE TALKS TO.
 *
 * docs/find-a-therapist-spec.md, sections 2.4, 2.5 and 10: the directory's
 * place search asks postcodes.io's UK place list first, then Nominatim at most
 * three times inside a 3-second deadline, and says so in one line when either
 * service is down. None of that can be proved against canned cache entries, so
 * the suite gets a real HTTP service shaped like both, answering only from
 * `_fat-places.ts`, which a spec can switch into the failures the spec names:
 *
 *   Nominatim:    up | timeout (holds the request 20 s) | 429 | slow (1.2 s each)
 *   postcodes.io: up | down (503)
 *
 * The playwright config points the directory at it with
 * `DIRECTORY_NOMINATIM_BASE_URL` (`<this>/nominatim`) and
 * `DIRECTORY_POSTCODES_IO_BASE_URL` (`<this>/postcodes-io`). Member address
 * geocoding keeps `NOMINATIM_BASE_URL` / `POSTCODES_IO_BASE_URL` and the dead
 * socket: this fake answers the directory and nothing else.
 *
 * Control (`FAT_GEO_CONTROL_PATH`): GET returns `{ nominatim, postcodes, calls }`,
 * POST `{ nominatim?, postcodes?, clearCalls? }` sets them. `calls` lists every
 * Nominatim request, so a spec can count the geocoder calls one search made.
 *
 * Run by playwright.config.ts as a webServer, under Bun:
 *
 *     bun tests/e2e/_fat-geo.ts --port <n>
 */

import { FAT_GEO_CONTROL_PATH, fatBasemapStyleUrl } from "./_fat-geo-url";
import {
  NOMINATIM_UK,
  NOMINATIM_WORLD,
  OUTAGE_PLACE_PATTERN,
  OUTCODES,
  POSTCODES,
  POSTCODES_IO_LOCAL_TYPE,
  POSTCODES_IO_PLACES,
  RAW_NOMINATIM_UK,
  RAW_NOMINATIM_WORLD,
  SLOW_DELAY_MS,
  TIMEOUT_HOLD_MS,
  outagePlace,
  type FatPlace,
  type GeocoderMode,
  type PostcodesMode,
} from "./_fat-places";

const portArg = process.argv.indexOf("--port");
const port = Number(portArg >= 0 ? process.argv[portArg + 1] : "") || 0;
if (!port) {
  console.error("!! _fat-geo.ts needs --port <n>. playwright.config.ts passes it.");
  process.exit(1);
}

let nominatimMode: GeocoderMode = "up";
let postcodesMode: PostcodesMode = "up";
const calls: { at: string; q: string; world: boolean }[] = [];

const norm = (q: string) => q.trim().toLowerCase().replace(/\s+/g, " ");
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const NOMINATIM_TYPE: Record<FatPlace["kind"], { cls: string; type: string; addresstype: string; rank: number }> = {
  country: { cls: "boundary", type: "administrative", addresstype: "country", rank: 4 },
  nation: { cls: "boundary", type: "administrative", addresstype: "state", rank: 8 },
  county: { cls: "boundary", type: "historic", addresstype: "county", rank: 12 },
  capital: { cls: "boundary", type: "administrative", addresstype: "city", rank: 16 },
  city: { cls: "boundary", type: "administrative", addresstype: "city", rank: 16 },
  council: { cls: "boundary", type: "administrative", addresstype: "city_district", rank: 14 },
  town: { cls: "place", type: "town", addresstype: "town", rank: 16 },
  suburb: { cls: "place", type: "suburb", addresstype: "suburb", rank: 20 },
  village: { cls: "place", type: "village", addresstype: "village", rank: 19 },
  hamlet: { cls: "place", type: "hamlet", addresstype: "hamlet", rank: 20 },
  island: { cls: "place", type: "island", addresstype: "island", rank: 17 },
  locality: { cls: "place", type: "locality", addresstype: "locality", rank: 25 },
};

function bbox(p: FatPlace): [string, string, string, string] {
  const ring = p.shape ? (p.shape.type === "Polygon" ? p.shape.coordinates.flat() : p.shape.coordinates.flat(2)) : null;
  if (!ring) return [p.centre.lat - 0.02, p.centre.lat + 0.02, p.centre.lng - 0.03, p.centre.lng + 0.03].map(String) as [string, string, string, string];
  const lats = ring.map((c) => c[1]);
  const lngs = ring.map((c) => c[0]);
  return [Math.min(...lats), Math.max(...lats), Math.min(...lngs), Math.max(...lngs)].map(String) as [string, string, string, string];
}

/** One Nominatim jsonv2 result, with every detail a caller may ask for. */
function nominatimResult(p: FatPlace, i: number) {
  const t = NOMINATIM_TYPE[p.kind];
  // A place with no boundary is a node; one with a boundary is a relation.
  const relation = !!p.shape;
  return {
    place_id: 900000 + i,
    licence: "Data © OpenStreetMap contributors, ODbL 1.0. http://osm.org/copyright (e2e fake)",
    osm_type: relation ? "relation" : "node",
    osm_id: 100000 + i,
    lat: String(p.centre.lat),
    lon: String(p.centre.lng),
    category: relation ? "boundary" : t.cls,
    type: relation ? (p.kind === "county" ? "historic" : "administrative") : t.type,
    place_rank: t.rank,
    importance: p.importance,
    addresstype: t.addresstype,
    name: p.name,
    display_name: [p.name, p.county, p.country].filter(Boolean).join(", "),
    address: {
      [t.addresstype]: p.name,
      ...(p.county ? { county: p.county } : {}),
      country: p.country,
      country_code: p.countryCode,
    },
    extratags: {
      ...(p.population != null ? { population: String(p.population) } : {}),
      ...(p.kind === "capital" ? { capital: "yes" } : {}),
      ...(p.kind === "council" ? { "admin_level": "8" } : {}),
    },
    namedetails: { name: p.name, "name:en": p.english.replace(/^the /, "") },
    boundingbox: bbox(p),
    geojson: p.shape ?? { type: "Point", coordinates: [p.centre.lng, p.centre.lat] },
  };
}

/** One postcodes.io /places result. */
function placesResult(p: FatPlace, i: number) {
  return {
    code: `osgb40000000${String(i).padStart(5, "0")}`,
    name_1: p.name,
    name_1_lang: null,
    name_2: null,
    name_2_lang: null,
    local_type: POSTCODES_IO_LOCAL_TYPE[p.kind] ?? "Other Settlement",
    outcode: null,
    county_unitary: p.county ?? null,
    county_unitary_type: p.county ? "County" : null,
    district_borough: p.kind === "suburb" ? p.county ?? null : null,
    district_borough_type: p.kind === "suburb" ? "London Borough" : null,
    region: null,
    country: "England",
    longitude: p.centre.lng,
    latitude: p.centre.lat,
    population: p.population ?? null,
  };
}

async function nominatim(url: URL): Promise<Response> {
  const q = norm(url.searchParams.get("q") ?? "");
  const world = !url.searchParams.get("countrycodes");
  calls.push({ at: new Date().toISOString(), q, world });
  if (nominatimMode === "timeout") {
    await sleep(TIMEOUT_HOLD_MS);
    return json({ error: "timeout (e2e fake)" }, 504);
  }
  if (nominatimMode === "429") return json({ error: "Too many requests (e2e fake)" }, 429);
  if (nominatimMode === "slow") await sleep(SLOW_DELAY_MS);
  const limit = Number(url.searchParams.get("limit")) || 10;
  const raw = (world ? RAW_NOMINATIM_WORLD : RAW_NOMINATIM_UK)[q];
  if (raw) return json(raw.slice(0, limit));
  const answers = OUTAGE_PLACE_PATTERN.test(q) ? [outagePlace(q)] : ((world ? NOMINATIM_WORLD : NOMINATIM_UK)[q] ?? []);
  return json(answers.slice(0, limit).map(nominatimResult));
}

function postcodesIo(path: string, url: URL): Response {
  if (postcodesMode === "down") return json({ status: 503, error: "Service unavailable (e2e fake)" }, 503);
  const compact = (s: string) => s.replace(/\s+/g, "").toUpperCase();
  let m: RegExpMatchArray | null;
  if (path === "/places") {
    const q = norm(url.searchParams.get("q") ?? url.searchParams.get("query") ?? "");
    const limit = Number(url.searchParams.get("limit")) || 10;
    const hits = OUTAGE_PLACE_PATTERN.test(q) ? [outagePlace(q)] : q ? POSTCODES_IO_PLACES.filter((p) => p.name.toLowerCase().startsWith(q)) : [];
    return json({ status: 200, result: hits.slice(0, limit).map(placesResult) });
  }
  if ((m = path.match(/^\/postcodes\/([^/]+)$/))) {
    const pc = POSTCODES.find((p) => compact(p.postcode) === compact(decodeURIComponent(m![1]!)));
    if (!pc) return json({ status: 404, error: "Postcode not found" }, 404);
    return json({ status: 200, result: { postcode: pc.postcode, latitude: pc.lat, longitude: pc.lng, outcode: pc.postcode.split(" ")[0], admin_district: pc.district, admin_ward: pc.ward ?? null, country: "England" } });
  }
  if ((m = path.match(/^\/outcodes\/([^/]+)$/))) {
    const oc = OUTCODES.find((p) => p.postcode === compact(decodeURIComponent(m![1]!)));
    if (!oc) return json({ status: 404, error: "Outcode not found" }, 404);
    return json({ status: 200, result: { outcode: oc.postcode, latitude: oc.lat, longitude: oc.lng, admin_district: [oc.district], country: ["England"] } });
  }
  if ((m = path.match(/^\/postcodes\/([^/]+)\/autocomplete$/))) {
    const pre = compact(decodeURIComponent(m[1]!));
    return json({ status: 200, result: POSTCODES.map((p) => p.postcode).filter((p) => compact(p).startsWith(pre)) });
  }
  return json({ status: 404, error: "Not in the e2e fake (tests/e2e/_fat-geo.ts)" }, 404);
}

/**
 * THE BASEMAP EVERY MAP IN THE SUITE DRAWS: a plain ground, no sources, no
 * tiles (`BASEMAP_STYLE_URL`). MapLibre still builds its WebGL map and fires
 * `load`, so `data-basemap="painted"` keeps its meaning. The real styles' vector
 * tiles came from the internet and were rasterised by Chromium's software GL
 * (SwiftShader), a second or more of main-thread work per map that grew past
 * the test timeout when the Mac was busy (trains 149, 151, 164).
 */
const BASEMAP_STYLE_PATH = new URL(fatBasemapStyleUrl()).pathname;
const basemapStyle = () =>
  new Response(JSON.stringify({ version: 8, sources: {}, layers: [{ id: "ground", type: "background", paint: { "background-color": "#f2f2f0" } }] }), {
    headers: { "content-type": "application/json", "access-control-allow-origin": "*" },
  });

Bun.serve({
  port,
  hostname: "127.0.0.1",
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === FAT_GEO_CONTROL_PATH) {
      if (req.method === "POST") {
        const body = (await req.json().catch(() => ({}))) as { nominatim?: GeocoderMode; postcodes?: PostcodesMode; clearCalls?: boolean };
        if (body.nominatim) nominatimMode = body.nominatim;
        if (body.postcodes) postcodesMode = body.postcodes;
        if (body.clearCalls) calls.length = 0;
      }
      return json({ nominatim: nominatimMode, postcodes: postcodesMode, calls });
    }
    if (url.pathname === BASEMAP_STYLE_PATH) return basemapStyle();
    if (url.pathname === "/nominatim/search") return nominatim(url);
    if (url.pathname.startsWith("/postcodes-io/")) return postcodesIo(url.pathname.slice("/postcodes-io".length), url);
    return json({ error: `Not in the e2e fake: ${url.pathname} (tests/e2e/_fat-geo.ts)` }, 404);
  },
});

console.log(`fat-geo fake listening on ${port}`);
