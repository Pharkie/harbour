import { readFileSync } from "node:fs";

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Parsing REAL geocoder responses.
//
// The rest of the suite does not touch the network (geocode-stub.ts). That buys
// speed and determinism, and it costs the one thing worth keeping: contact with
// what these services actually send. So this file pins the parsers against
// response bodies captured from the live APIs — see
// tests/fixtures/geocode/README.md for the exact requests.
//
// Nobody wrote these fixtures by hand, and that is the point. A fixture typed
// from memory proves the parser agrees with its author; CLAUDE.md's
// reality-check rule wants one side of the assertion to come from the artefact.

const FIXTURES = new URL("../fixtures/geocode/", import.meta.url);
const fixture = (name: string) => readFileSync(new URL(name, FIXTURES), "utf8");

// 🛑 THESE ARE CACHED LOOKUPS, so the parsers only run on a cache MISS.
// Both functions answer out of `geocode_cache` when they can
// (services/geocode.ts), and two of the cases below ask the same question twice
// on purpose — the success, then the outage. Without a truncate between them the
// second would be served the first one's answer and the test would pass while
// proving nothing about the branch it names.
const hasDb = await testDbAvailable();

const realFetch = globalThis.fetch;
beforeAll(async () => {
  // Points DATABASE_URL at the test database before src/db/client.ts is first
  // imported, which the dynamic imports inside each case then pick up.
  if (hasDb) await getTestDb();
});
beforeEach(async () => {
  if (hasDb) await resetDb();
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Reply with this exact body to whatever is asked for, once. */
function replyWith(body: string, status = 200) {
  globalThis.fetch = (async () => new Response(body, { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
}

describe.skipIf(!hasDb)("geocodeLocation, against a captured Nominatim response", () => {
  it("reads the coordinates a real reply carries", async () => {
    const { geocodeLocation } = await import("../../src/services/directory.js");
    replyWith(fixture("nominatim-athens-gr.json"));

    const got = await geocodeLocation("Athens, GR");

    // From the captured body: {"lat":"37.9755648","lon":"23.7348324"}.
    // TWO conversions the parser has to get right, and both are invisible in a
    // hand-written fixture: Nominatim sends the numbers as STRINGS, and calls
    // longitude `lon` where the rest of this codebase says `lng`.
    expect(got).toEqual({ lat: 37.9755648, lng: 23.7348324 });
    expect(typeof got!.lat).toBe("number");
  });

  it("returns null for the empty array Nominatim sends when nothing matches", async () => {
    const { geocodeLocation } = await import("../../src/services/directory.js");
    replyWith("[]");
    expect(await geocodeLocation("nowhere at all")).toBeNull();
  });

  it("returns null rather than throwing when the service is unreachable", async () => {
    const { geocodeLocation } = await import("../../src/services/directory.js");
    globalThis.fetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    // A geocoder outage must not take a member's profile save down with it.
    expect(await geocodeLocation("Athens, GR")).toBeNull();
  });
});

describe.skipIf(!hasDb)("geocodePostcode, against a captured postcodes.io response", () => {
  it("reads latitude and longitude out of the result envelope", async () => {
    const { geocodePostcode } = await import("../../src/services/directory.js");
    replyWith(fixture("postcodesio-sw1a1aa.json"));

    // The payload nests them under `result`, alongside 44 other fields.
    expect(await geocodePostcode("SW1A 1AA")).toEqual({ lat: 51.50101, lng: -0.141563 });
  });

  it("returns null for a TERMINATED postcode, which answers 404 with coordinates in it", async () => {
    const { geocodePostcode } = await import("../../src/services/directory.js");
    replyWith(fixture("postcodesio-n51aa-terminated.json"), 404);

    // This one is a trap worth pinning. N5 1AA was retired in December 1992, and
    // postcodes.io answers 404 — but the body still CONTAINS a latitude and
    // longitude, under `terminated`. A parser that reached for coordinates
    // wherever it found them would happily place somebody using a postcode that
    // has not existed for thirty years. Checking res.ok first is what stops it.
    expect(await geocodePostcode("N5 1AA")).toBeNull();
  });
});
