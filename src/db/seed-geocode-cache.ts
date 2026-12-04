import { db } from "./client.js";
import capturedOutcodes from "./fixtures/postcodesio-outcodes.json" with { type: "json" };
import { geocodeCache } from "./schema/index.js";
import { placeFromPostcodesIo } from "../lib/placed-country.js";
import { NOMINATIM, POSTCODES_IO, cacheKey } from "../services/geocode.js";

/**
 * THE GEOCODER ANSWERS THE TEST SUITE IS ALLOWED TO ALREADY KNOW.
 *
 * 🛑 Every one of these is a REAL PLACE with the REAL COORDINATES the real
 * service gave for the exact string Harbour sends. They are fixtures in the
 * sense that a test depends on them being present; they are not invented data,
 * and a member whose town is Athens gets the same row a live lookup would have
 * written. That is the difference between seeding a cache and stubbing a
 * service — the code under test still does all of its own work, and the only
 * thing removed is the socket.
 *
 * WHY: a gate a third party can fail is not a gate, whether it fails by a 429,
 * an outage or a dropped connection. `playwright.config.ts` points the server's
 * lookups at a dead socket (`NOMINATIM_BASE_URL`, `POSTCODES_IO_BASE_URL`), so
 * the address specs pass out of this cache or not at all. The parsers keep their
 * contact with reality through the captured BODIES
 * (`tests/integration/placed-country.integration.test.ts`,
 * `tests/unit/postcode-lookup.test.ts`).
 *
 * WHERE THE VALUES CAME FROM, so a reviewer can check rather than trust: the
 * full response bodies are saved in tests/fixtures/geocode/ (for Nominatim,
 * `nominatim-athens-greece.json`, `nominatim-aversa-italy.json`,
 * `nominatim-london.json`, captured with Harbour's own User-Agent), so every
 * number below can be diffed against the bytes it came from. `N5 1AA` is a
 * NEGATIVE entry, and a real one: it is retired, and postcodes.io answers 404.
 *
 * WHAT IS NOT HERE: `JE2 3JS`, the seeded Jersey member's postcode.
 * `crownDependencyOf` routes a JE/GY postcode to Nominatim before the postcode
 * service is asked, so nothing in the suite ever asks; seeding it would be a row
 * asserting a path that does not exist.
 */
export type GeocodeCacheFixture = {
  provider: string;
  /** The string Harbour sends, before normalisation — written the way a member
   *  would type it so the row can be matched to the form that produces it. */
  query: string;
  /** Null = a negative entry: the provider answered, and knows nowhere by that
   *  name. */
  point: { lat: number; lng: number } | null;
  displayName: string | null;
  /** The country the provider placed it in, and for the UK the nation — what
   *  `members.placed_country/_nation` are derived from. Read off the
   *  `addressdetails=1` captures (tests/fixtures/geocode/nominatim-addr-*.json)
   *  and postcodes.io's `country`. Null on a negative entry. */
  country: string | null;
  nation: string | null;
  /** Which form or spec asks this question, and where the answer came from. */
  note: string;
};

/**
 * EVERY DISTRICT THE 700 FIXTURE MEMBERS LIVE IN, DERIVED FROM CAPTURED BYTES.
 *
 * 🛑 THE HALF OF THIS FILE THAT NO GREP WOULD FIND. The rows below it are
 * postcodes a SPEC types. These are postcodes the SEED types, and a spec that
 * edits a seeded member's address and puts it back re-geocodes whatever
 * district that member is in. An unanswered
 * lookup writes a null latitude, so the member drops off the directory map and a
 * spec three files away goes red. So the set is closed at the source: all 30
 * districts, whatever any index picks.
 *
 * 🛑 NOTHING HERE IS TYPED BY HAND. The bodies in
 * `fixtures/postcodesio-outcodes.json` are verbatim responses captured by
 * `bun scripts/dev/capture-geocode-fixtures.ts`, and the country and nation come
 * out of `placeFromPostcodesIo` — the same function the live path uses, so a
 * change to the rule moves the seed with it. `WC1` answers **404**: a real
 * negative, because WC1 is not an outward code on its own (WC1A, WC1B are), and
 * a member seeded into it is genuinely unplaceable by postcode.
 *
 * The mapping below mirrors `fetchPostcodesIo` in services/geocode.ts: 404 is a
 * definite miss, a missing or non-numeric latitude is a miss, and
 * `admin_district` becomes a display name only when it is a STRING — on an
 * outcode it is an array, because a district can straddle two boroughs.
 */
type CapturedOutcode = {
  status?: number;
  result?: { latitude?: unknown; longitude?: unknown; admin_district?: unknown; country?: unknown } | null;
};

export const FIXTURE_OUTCODE_FIXTURES: readonly GeocodeCacheFixture[] = Object.entries(
  capturedOutcodes as Record<string, CapturedOutcode | string>,
)
  // The two leading `_captured` / `_why` strings are provenance, not answers.
  .filter((entry): entry is [string, CapturedOutcode] => !entry[0].startsWith("_"))
  .map(([outcode, body]) => {
    const r = body.result;
    const hit = body.status !== 404 && r != null && typeof r.latitude === "number" && typeof r.longitude === "number";
    const placed = hit ? placeFromPostcodesIo(r!.country, outcode) : { country: null, nation: null };
    return {
      provider: POSTCODES_IO,
      query: outcode,
      point: hit ? { lat: r!.latitude as number, lng: r!.longitude as number } : null,
      displayName: hit && typeof r!.admin_district === "string" ? (r!.admin_district as string) : null,
      country: placed.country,
      nation: placed.nation,
      note: `a district src/db/fixtures/members.json puts seeded members in; captured verbatim in fixtures/postcodesio-outcodes.json (${body.status ?? 200}).`,
    };
  });

export const GEOCODE_CACHE_FIXTURES: readonly GeocodeCacheFixture[] = [
  ...FIXTURE_OUTCODE_FIXTURES,
  {
    provider: NOMINATIM,
    query: "Athens, Greece",
    point: { lat: 37.9755648, lng: 23.7348324 },
    displayName: "Αθήνα, Δήμος Αθηναίων, Περιφερειακή Ενότητα Κεντρικού Τομέα Αθηνών, Περιφέρεια Αττικής, Αποκεντρωμένη Διοίκηση Αττικής, 105 57, Ελλάς",
    country: "Greece",
    nation: null,
    note: "a town and country outside the UK. Nominatim, 2026-09-04; country_code gr from nominatim-addr-athens-greece.json, 2026-09-06.",
  },
  {
    provider: NOMINATIM,
    query: "Aversa, Italy",
    point: { lat: 40.973212, lng: 14.204928 },
    displayName: "Aversa, Caserta, Campania, 81031, Italia",
    country: "Italy",
    nation: null,
    note: "a second town and country outside the UK. Nominatim, 2026-09-04; country_code it from nominatim-addr-aversa-italy.json, 2026-09-06.",
  },
  {
    provider: NOMINATIM,
    query: "London",
    point: { lat: 51.5074456, lng: -0.1277653 },
    displayName: "Greater London, England, United Kingdom",
    country: "United Kingdom",
    nation: "England",
    note: "the town the address specs type. Nominatim, 2026-09-04; country_code gb, state England from nominatim-addr-london.json, 2026-09-06.",
  },
  {
    provider: NOMINATIM,
    query: "Carrickmara co.clare",
    point: { lat: 52.741, lng: -9.512 },
    displayName: "Carrickmara, County Clare, Munster, Ireland",
    country: "Ireland",
    nation: null,
    note: "the seed's Niamh Keane, whose town is in Ireland while her typed country says United Kingdom. nominatim-addr-carrickmara-co-clare.json, 2026-09-06.",
  },
  {
    provider: POSTCODES_IO,
    query: "SW1A 1AA",
    point: { lat: 51.50101, lng: -0.141563 },
    displayName: "Westminster",
    country: "United Kingdom",
    nation: "England",
    note: "tests/fixtures/geocode/postcodesio-sw1a1aa.json, captured 2026-08-07 — `country: \"England\"` is in that body.",
  },
  {
    provider: POSTCODES_IO,
    query: "N5 1AA",
    point: null,
    displayName: null,
    country: null,
    nation: null,
    note: "TERMINATED December 1992 — postcodes.io answers 404. The negative entry, and a real one. tests/fixtures/geocode/postcodesio-n51aa-terminated.json, 2026-08-07.",
  },
  // THE ADDRESSES THAT COULD NOT BE PLACED — the seed's rows for that report. A
  // Crown Dependency postcode is placed by Nominatim as "<town>, Jersey"
  // (home-address.ts), never by the postcode service, so the seeded Jersey
  // member's answer is this row.
  {
    provider: NOMINATIM,
    query: "St Helier, Jersey",
    point: { lat: 49.1856637, lng: -2.1102277 },
    displayName: "St Helier, Jersey",
    country: "Jersey",
    nation: null,
    note: "the seed's Jersey member (JE2 3JS, St Helier). Nominatim, 2026-09-06; country_code je from nominatim-addr-st-helier-jersey.json.",
  },
  {
    provider: NOMINATIM,
    query: "Est Harlow, Nova Scotia, Canada",
    point: null,
    displayName: null,
    country: null,
    nation: null,
    note: "an invented town, misspelt (East Harlow) — Nominatim answers [] (nominatim-est-harlow-nova-scotia.json, 2026-09-06). The seed's 'Town not found' row, which a Retry finds here.",
  },
  {
    provider: POSTCODES_IO,
    query: "MI6 9RE",
    point: null,
    displayName: null,
    country: null,
    nation: null,
    note: "a nonsense postcode from the beta's register — postcodes.io answers 404 (postcodesio-mi69re.json, 2026-09-06). The seed's 'Postcode not known' row.",
  },
  // ── THE POSTCODES THE E2E SPECS TYPE ────────────────────────────────────────
  // Bodies saved beside the others in tests/fixtures/geocode/, so every number
  // below can be diffed against the bytes it came from. A postcode no spec types
  // is a row to delete, not a row to keep in case.
  {
    provider: POSTCODES_IO,
    query: "SW4 7AA",
    point: { lat: 51.461518, lng: -0.137855 },
    displayName: "Lambeth",
    country: "United Kingdom",
    nation: "England",
    note: "directory.spec.ts and account-profile-no-silent-loss.spec.ts — the practice postcode. postcodesio-sw47aa.json, 2026-09-06.",
  },
  {
    provider: POSTCODES_IO,
    query: "N5",
    point: { lat: 51.553904580722886, lng: -0.09853610843373489 },
    // 🛑 NULL ON PURPOSE, AND IT IS THE OUTCODE ENDPOINT'S SHAPE RATHER THAN A
    // GAP IN THE CAPTURE. `/outcodes/N5` answers `"admin_district":
    // ["Hackney","Islington"]` — an ARRAY, because a district can straddle two
    // — and fetchPostcodesIo records a display name only when it is a string.
    displayName: null,
    country: "United Kingdom",
    nation: "England",
    note: "directory.spec.ts searches for it in the main box, which then ranks by distance. The DISTRICT alone, the form most of prod's members have. `country` is [\"England\"], an array. postcodesio-outcode-n5.json, 2026-09-06.",
  },
];

/**
 * Put the fixtures in the cache. Idempotent, and safe to run against a database
 * that already has real rows in it — it touches only the keys listed above.
 *
 * Called from the seed AND from the e2e suite's globalSetup, on purpose: the
 * seed alone would leave a spec depending on when the database was last
 * rebuilt.
 */
export async function seedGeocodeCache(): Promise<number> {
  for (const fixture of GEOCODE_CACHE_FIXTURES) {
    await db
      .insert(geocodeCache)
      .values({
        provider: fixture.provider,
        query: cacheKey(fixture.query),
        lat: fixture.point?.lat ?? null,
        lng: fixture.point?.lng ?? null,
        displayName: fixture.displayName,
        country: fixture.country,
        nation: fixture.nation,
      })
      .onConflictDoUpdate({
        target: [geocodeCache.provider, geocodeCache.query],
        set: {
          lat: fixture.point?.lat ?? null,
          lng: fixture.point?.lng ?? null,
          displayName: fixture.displayName,
          country: fixture.country,
          nation: fixture.nation,
          fetchedAt: new Date(),
        },
      });
  }
  return GEOCODE_CACHE_FIXTURES.length;
}
