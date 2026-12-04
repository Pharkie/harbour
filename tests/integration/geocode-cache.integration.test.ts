import { readFileSync } from "node:fs";

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * THE CACHE AND THE RATE LIMIT, PROVED BY COUNTING REQUESTS.
 *
 * 🛑 A test that only checks the ANSWER cannot tell a cache from a fast network.
 * Every assertion here is about how many times `fetch` was called, or how far
 * apart two calls left — because the thing being fixed is TRAFFIC, and the
 * traffic is invisible in the return value.
 *
 * Why. Nominatim's usage policy requires both a cache and a rate limit
 * (https://operations.osmfoundation.org/policies/nominatim/), and breaking it
 * gets Harbour's user agent answered 429 for an hour at a time. Every address
 * save goes through here, and so does the WordPress import geocoding every
 * member in one pass.
 *
 * The response bodies are the ones captured from the live services in
 * tests/fixtures/geocode/, not hand-written — so the parsing under test still
 * meets real bytes (CLAUDE.md's reality-check rule).
 */
const FIXTURES = new URL("../fixtures/geocode/", import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, FIXTURES), "utf8");

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("the geocode cache (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let geocode: typeof import("../../src/services/geocode.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const realFetch = globalThis.fetch;
  /** Every URL the code under test asked for, in order. */
  let asked: string[] = [];

  /** Answer every request with this body, and count the asking. */
  function replyWith(body: string, status = 200): void {
    globalThis.fetch = (async (input: unknown) => {
      asked.push(String(input instanceof Request ? input.url : input));
      return new Response(body, { status, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
  }

  /** Fail every request the way a dead socket does, and count the asking. */
  function replyWithACorpse(): void {
    globalThis.fetch = (async (input: unknown) => {
      asked.push(String(input instanceof Request ? input.url : input));
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
  }

  beforeAll(async () => {
    // getTestDb() first: it points DATABASE_URL at the test database before
    // src/db/client.ts is imported for the first time.
    db = await getTestDb();
    geocode = await import("../../src/services/geocode.js");
    schema = await import("../../src/db/schema/index.js");
  });

  beforeEach(async () => {
    await resetDb();
    asked = [];
    geocode.resetNominatimLimiterForTests();
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    process.env.NOMINATIM_MIN_INTERVAL_MS = "0";
  });

  it("asks the provider once, then answers out of the table", async () => {
    replyWith(fixture("nominatim-athens-gr.json"));

    const first = await geocode.geocodeLocationDetailed("Athens, GR");
    const second = await geocode.geocodeLocationDetailed("Athens, GR");

    expect(first.source).toBe("live");
    expect(second.source).toBe("cache");
    // The assertion that matters. Two lookups, one request.
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("nominatim");

    // Same place both times. `toBeCloseTo`, not `toEqual`: the cached point has
    // been through a `real` column, which is float4 — the same rounding the
    // coordinates take on their way into members.latitude, so a member's pin is
    // where it always was, ~10cm from Nominatim's own answer.
    expect(second.point!.lat).toBeCloseTo(first.point!.lat, 4);
    expect(second.point!.lng).toBeCloseTo(first.point!.lng, 4);
    expect(first.point).toEqual({ lat: 37.9755648, lng: 23.7348324 });

    // And it is in the table, under the key the next process will look for.
    const rows = await db.select().from(schema.geocodeCache);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.provider).toBe("nominatim");
    expect(rows[0]!.query).toBe("athens, gr");
    // What Nominatim called the place, kept so a wrong pin can be diagnosed
    // without replaying the request. Greek, because Nominatim answers in the
    // local language — a fact worth pinning, since a `display_name` written
    // from imagination would have said "Athens, Greece".
    expect(rows[0]!.displayName).toContain("Αθήνα");
  });

  it("matches a query typed differently — the key is normalised on both sides", async () => {
    replyWith(fixture("nominatim-athens-gr.json"));

    await geocode.geocodeLocationDetailed("Athens, GR");
    // 🛑 The failure this stops is silent: a key normalised one way going in and
    // another coming out is a cache that never hits, writes a row per lookup,
    // and from the outside looks exactly like a cache that works.
    const again = await geocode.geocodeLocationDetailed("  aThens,   gr  ");

    expect(again.source).toBe("cache");
    expect(asked).toHaveLength(1);
    expect(await db.select().from(schema.geocodeCache)).toHaveLength(1);
  });

  it("remembers a definite 'nowhere', so an unplaceable town is not re-asked on every save", async () => {
    // An empty array is what Nominatim really sends when it knows nowhere by
    // that name — an answer, and a stable one.
    replyWith("[]");

    const first = await geocode.geocodeLocationDetailed("nowhere at all");
    const second = await geocode.geocodeLocationDetailed("nowhere at all");

    expect(first).toMatchObject({ point: null, source: "live" });
    expect(second).toMatchObject({ point: null, source: "cache" });
    expect(asked).toHaveLength(1);

    const [row] = await db.select().from(schema.geocodeCache);
    expect(row, "a definite miss must be remembered, or every profile save asks again").toBeTruthy();
    expect(row!.lat).toBeNull();
    expect(row!.lng).toBeNull();
  });

  it("caches postcodes.io's 404 for a TERMINATED postcode, which is also an answer", async () => {
    // N5 1AA was retired in December 1992. postcodes.io answers 404 with a body
    // that still contains coordinates, under `terminated` — so this pins two
    // things at once: the status is checked before the numbers are believed,
    // and the refusal is cached, because a retired postcode does not come back.
    replyWith(fixture("postcodesio-n51aa-terminated.json"), 404);

    expect(await geocode.geocodePostcodeDetailed("N5 1AA")).toMatchObject({ point: null, source: "live" });
    expect(await geocode.geocodePostcodeDetailed("N5 1AA")).toMatchObject({ point: null, source: "cache" });
    expect(asked).toHaveLength(1);

    const [row] = await db.select().from(schema.geocodeCache);
    expect(row!.provider).toBe("postcodes.io");
    expect(row!.query).toBe("n5 1aa");
    expect(row!.lat).toBeNull();
  });

  it("🛑 answers 'unknown' on a 429 — without throwing, and WITHOUT remembering it", async () => {
    replyWith("<html>Too many requests</html>", 429);

    const throttled = await geocode.geocodeLocationDetailed("Athens, GR");

    // A save must not fail because OpenStreetMap is having a bad minute. The
    // member simply has no coordinates and is not on the map, which is what
    // every caller already did with a failed geocode.
    expect(throttled).toEqual({ point: null, source: "unavailable", displayName: null, country: null, nation: null, region: null });
    expect(await db.select().from(schema.geocodeCache), "a 429 is not a fact about a place").toHaveLength(0);

    // 🛑 AND THE NEXT ATTEMPT MUST TRY AGAIN. Caching the throttle as "there is
    // no such place" would turn one bad hour at the provider into a permanently
    // unplaceable member — worse than the bug being fixed.
    replyWith(fixture("nominatim-athens-gr.json"));
    const recovered = await geocode.geocodeLocationDetailed("Athens, GR");
    expect(recovered.source).toBe("live");
    expect(recovered.point).toEqual({ lat: 37.9755648, lng: 23.7348324 });
    expect(asked).toHaveLength(2);
    expect(await db.select().from(schema.geocodeCache)).toHaveLength(1);
  });

  it("answers 'unknown' on a dead socket too, and remembers nothing", async () => {
    replyWithACorpse();

    expect(await geocode.geocodeLocationDetailed("Athens, GR")).toMatchObject({ point: null, source: "unavailable" });
    expect(await db.select().from(schema.geocodeCache)).toHaveLength(0);
  });

  /**
   * 🛑 THE SPACING IS ASSERTED WITH A TOLERANCE, AND THE TOLERANCE IS THE POINT.
   *
   * These two tests measure a deadline the limiter derives from POSTGRES's
   * `now()` (`claimSharedSlot`) against the test process's own `Date.now()`, and
   * on a loaded gate the two disagree by a few percent. Neither container clock
   * skew nor timer granularity explains it, so nothing here claims a cause.
   *
   * So the assertion is the one the limiter actually owes: two live requests are
   * spaced by essentially the interval. What it guards against is a limiter that
   * does not space at all, and that failure is two orders of magnitude away — an
   * ungated pair returns in single-digit milliseconds, not 200+. A 100ms
   * tolerance cannot hide it.
   *
   * 🛑 AND IT IS ONLY THESE TWO. The cross-process test below asserts 80% of the
   * interval, the same allowance on the same limiter for the same reason.
   * "Falls back to this process's own clock" keeps the exact interval
   * deliberately: it never leaves the local clock, so it is worth more as a
   * discriminator than as one more relaxed bound.
   */
  const SPACING_TOLERANCE_MS = 100;
  /**
   * The interval these tests run the limiter at. The spacing is the same
   * arithmetic at any interval (`NOMINATIM_MIN_INTERVAL_MS` is the knob the
   * service reads), so the tests take a third of a second rather than the
   * policy's whole one; the policy's own number is pinned by the first test.
   */
  const SPACING_MS = 300;
  const spacedByAnInterval = (elapsed: number, what: string) =>
    expect(elapsed, `${what} took ${elapsed}ms; the limiter spaces them ${SPACING_MS}ms apart`).toBeGreaterThanOrEqual(SPACING_MS - SPACING_TOLERANCE_MS);

  it("spaces two live Nominatim requests by the interval, which is a second by default", async () => {
    // The policy's number. The suite runs with the gate at zero
    // (tests/setup.ts), because nothing here talks to OSM, and these tests at
    // SPACING_MS.
    expect(geocode.NOMINATIM_DEFAULT_INTERVAL_MS).toBe(1000);
    process.env.NOMINATIM_MIN_INTERVAL_MS = String(SPACING_MS);
    geocode.resetNominatimLimiterForTests();
    replyWith("[]");

    const started = Date.now();
    // Different queries, so the second one is a live request and not a cache hit
    // — the limiter has nothing to do with answers it never has to fetch.
    await geocode.geocodeLocationDetailed("first place");
    await geocode.geocodeLocationDetailed("second place");
    const elapsed = Date.now() - started;

    expect(asked, "both were live lookups, or this measures nothing").toHaveLength(2);
    spacedByAnInterval(elapsed, "two live lookups");
  });

  it("shares that one queue with the directory's place search", async () => {
    // 🛑 TWO INDEPENDENT ONE-PER-SECOND LIMITERS IN ONE PROCESS ARE TWO REQUESTS
    // A SECOND, which is what the policy caps. services/directory.ts's
    // `fetchPlace` keeps its own in-memory cache — it is fed arbitrary public
    // search text — but it must queue here.
    process.env.NOMINATIM_MIN_INTERVAL_MS = String(SPACING_MS);
    geocode.resetNominatimLimiterForTests();
    replyWith("[]");

    const started = Date.now();
    await geocode.geocodeLocationDetailed("somewhere");
    await geocode.underNominatimLimit(async () => fetch("https://nominatim.openstreetmap.org/search?q=x"));
    spacedByAnInterval(Date.now() - started, "a geocode and a place search");
    expect(asked).toHaveLength(2);
  });

  /**
   * 🛑 AND IT SHARES THE QUEUE WITH THE OTHER PROCESS ON THE BOX.
   *
   * The box runs more than one Harbour process:
   * `scripts/migrate/backfill-placed-country.ts` and
   * `scripts/migrate/geocode-members.ts` go out under `docker compose exec`, a
   * second bun process with the same `Harbour/1.0` User-Agent. With a
   * module-level timestamp, a backfill running while a member saves a town would
   * make two requests a second, and OSM answers that with a 429 that silences
   * this box for the best part of an hour.
   *
   * A SECOND PROCESS IS EXACTLY A FRESH MODULE VARIABLE beside a
   * `geocode_rate_gate` row somebody has already claimed from, which is what
   * `resetNominatimLimiterForTests()` models: it clears this process's clock
   * and deliberately leaves the shared row alone. Without the shared clock this
   * test measures ~0ms.
   */
  it("spaces a SECOND process's request too — the limit is per user agent, not per module", async () => {
    process.env.NOMINATIM_MIN_INTERVAL_MS = String(SPACING_MS);
    geocode.resetNominatimLimiterForTests();
    replyWith("[]");

    await geocode.geocodeLocationDetailed("the app's lookup");
    // The backfill starts, cold, knowing nothing about the request just made.
    geocode.resetNominatimLimiterForTests();
    const started = Date.now();
    await geocode.geocodeLocationDetailed("the backfill's lookup");
    const elapsed = Date.now() - started;

    expect(asked, "both were live lookups, or this measures nothing").toHaveLength(2);
    expect(elapsed, `the second process waited ${elapsed}ms; the shared clock owed it most of ${SPACING_MS}ms`).toBeGreaterThanOrEqual(SPACING_MS * 0.8);
  });

  it("falls back to this process's own clock when the shared row cannot be reached", async () => {
    // A database that cannot answer must not take geocoding down with it — the
    // same rule the cache keeps. What must NOT happen is the gate opening: a
    // dropped table is not permission to ask OSM twice a second.
    process.env.NOMINATIM_MIN_INTERVAL_MS = String(SPACING_MS);
    geocode.resetNominatimLimiterForTests();
    // 🛑 RENAMED, NOT DROPPED, and put back in the `finally`. `resetDb()` reads
    // every table by name and a missing one takes out the `beforeEach` of every
    // test that follows, so a `drop table` here would turn one assertion into
    // three red tests in the same file.
    await db.execute("alter table geocode_rate_gate rename to geocode_rate_gate_hidden");
    const realWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => void warnings.push(String(args[0]));
    try {
      replyWith("[]");
      const started = Date.now();
      await geocode.geocodeLocationDetailed("first place");
      await geocode.geocodeLocationDetailed("second place");
      const elapsed = Date.now() - started;
      expect(asked).toHaveLength(2);
      expect(elapsed, `two live lookups took ${elapsed}ms with no shared clock; the in-process one still owes ${SPACING_MS}ms`).toBeGreaterThanOrEqual(SPACING_MS);
      expect(warnings.some((w) => w.includes("shared Nominatim gate"))).toBe(true);
    } finally {
      console.warn = realWarn;
      await db.execute("alter table geocode_rate_gate_hidden rename to geocode_rate_gate");
    }
  });

  it("keeps the region: a full postcode's own, an outcode's from the nearest full postcode", async () => {
    // The nearest-postcode answer is a LIST; the body is the full postcode's
    // own captured result wrapped in one, which is the shape it answers.
    const full = JSON.parse(fixture("postcodesio-sw1a1aa.json")) as { result: unknown };
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input instanceof Request ? input.url : input);
      asked.push(url);
      const body = url.includes("/outcodes/") ? fixture("postcodesio-outcode-n5.json") : url.includes("/postcodes?") ? JSON.stringify({ status: 200, result: [full.result] }) : fixture("postcodesio-sw1a1aa.json");
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    expect(await geocode.geocodePostcodeDetailed("SW1A 1AA")).toMatchObject({ source: "live", nation: "England", region: "London" });
    expect(await geocode.geocodePostcodeDetailed("N5")).toMatchObject({ source: "live", nation: "England", region: "London" });
    expect(asked.filter((u) => u.includes("/postcodes?"))).toHaveLength(1);
    // And from the cache, without asking again.
    expect(await geocode.geocodePostcodeDetailed("N5")).toMatchObject({ source: "cache", region: "London" });
    expect(asked).toHaveLength(3);
  });

  it("re-asks a hit with no region under rederive, and only then", async () => {
    await db.insert(schema.geocodeCache).values({ provider: geocode.POSTCODES_IO, query: geocode.cacheKey("SW1A 1AA"), lat: 51.5, lng: -0.14, country: "United Kingdom", nation: "England" });
    replyWith(fixture("postcodesio-sw1a1aa.json"));
    expect(await geocode.geocodePostcodeDetailed("SW1A 1AA")).toMatchObject({ source: "cache", region: null });
    expect(asked).toHaveLength(0);
    expect(await geocode.geocodePostcodeDetailed("SW1A 1AA", { rederive: true })).toMatchObject({ source: "live", region: "London" });
    expect(asked).toHaveLength(1);
  });

  it("looks nothing up when there is nothing to look up", async () => {
    replyWith("[]");
    expect(await geocode.geocodeLocationDetailed("   ")).toMatchObject({ point: null, source: "skipped" });
    expect(asked).toHaveLength(0);
  });

  it("does not let a broken cache take geocoding down with it", async () => {
    // The table dropped out from under a running app. The lookup must still
    // answer — a map pin is not worth a 500 on a member's profile save.
    await db.execute("drop table geocode_cache");
    // The warning is the correct behaviour and its stack is half a screen of
    // noise in a passing run. Silenced here, and asserted instead.
    const realWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => void warnings.push(String(args[0]));
    try {
      replyWith(fixture("nominatim-athens-gr.json"));
      const answer = await geocode.geocodeLocationDetailed("Athens, GR");
      expect(answer.point).toEqual({ lat: 37.9755648, lng: 23.7348324 });
      expect(answer.source).toBe("live");
      // It said so, rather than failing in silence.
      expect(warnings.join(" ")).toContain("[geocode]");
    } finally {
      console.warn = realWarn;
      // Put it back for whatever runs next in this file's process — AND in
      // every later file of the run, and every run after: the test database
      // persists between runs, so a table recreated here without a column
      // the migrations added is a poisoned database that reads as a broken
      // service: a missing `country`/`nation` (20260906T124643_placed_country)
      // fails the cache's writes in silence for the rest of the suite (and `region`,
      // 20261028T122347_placed_region). Keep this
      // in step with src/db/schema/geocode.ts.
      await db.execute(`
        create table geocode_cache (
          provider text not null,
          query text not null,
          lat real,
          lng real,
          display_name text,
          country text,
          nation text,
          region text,
          fetched_at timestamptz not null default now(),
          constraint geocode_cache_pk primary key (provider, query),
          constraint geocode_cache_point_complete check ((lat is null) = (lng is null))
        )`);
    }
  });
});

describe.skipIf(!hasDb)("the fixtures the e2e suite leans on", () => {
  it("are in the cache after a seed, so the suite needs no geocoder", async () => {
    await getTestDb();
    await resetDb();
    const { seedGeocodeCache, GEOCODE_CACHE_FIXTURES } = await import("../../src/db/seed-geocode-cache.js");
    const { geocodeCache } = await import("../../src/db/schema/index.js");
    const { geocodeLocationDetailed } = await import("../../src/services/geocode.js");

    // 🛑 NO fetch STUB HERE, AND THAT IS THE POINT. If the seed has not put the
    // answers where the service looks for them, this reaches the real internet
    // and the assertion below fails on `source` — which is exactly what would
    // happen to the e2e suite.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("the seeded cache should have answered this without a network call");
    }) as unknown as typeof fetch;
    try {
      await seedGeocodeCache();

      const athens = await geocodeLocationDetailed("Athens, Greece");
      expect(athens.source).toBe("cache");
      // A loose box: Athens is around 38.0N, 23.7E.
      expect(athens.point!.lat).toBeGreaterThan(37);
      expect(athens.point!.lat).toBeLessThan(39);
      expect(athens.point!.lng).toBeGreaterThan(22);
      expect(athens.point!.lng).toBeLessThan(25);

      const aversa = await geocodeLocationDetailed("Aversa, Italy");
      expect(aversa.source).toBe("cache");
      // Aversa is near Naples: roughly 41.0N, 14.2E.
      expect(aversa.point!.lat).toBeGreaterThan(40);
      expect(aversa.point!.lat).toBeLessThan(42);
      expect(aversa.point!.lng).toBeGreaterThan(13);
      expect(aversa.point!.lng).toBeLessThan(15);
    } finally {
      globalThis.fetch = realFetch;
    }

    const { db } = await import("../../src/db/client.js");
    expect(await db.select().from(geocodeCache)).toHaveLength(GEOCODE_CACHE_FIXTURES.length);

    // Idempotent — the seed runs on every `db:worktree`, and globalSetup runs it
    // again before every e2e run.
    await seedGeocodeCache();
    expect(await db.select().from(geocodeCache)).toHaveLength(GEOCODE_CACHE_FIXTURES.length);
  });
});
