import { readFileSync } from "node:fs";

/**
 * Stops the test suite calling the live internet, WITHOUT stopping the parsers
 * being tested.
 *
 * Why: a test that geocodes through the real `nominatim.openstreetmap.org`
 * goes red whenever the service is slow, for a reason unrelated to any
 * change, which is how people learn to ignore failures. It would also fail
 * every time on a CI box with no outbound network.
 *
 * The bigger reason is not the tests. **Nominatim blocks abusers** — its usage
 * policy caps requests at roughly one a second — and the address it would block
 * is the Society's. That breaks the live directory's "near me" search, which is
 * a production outage caused by a test.
 *
 * WHY STUB `fetch` RATHER THAN MOCK `geocodeLocation`. Mocking the function
 * would mean the code under test never runs: the URL construction, the string
 * →number conversion, the `lon`/`lng` rename, the not-ok and empty-array
 * branches would all be replaced by a value someone typed. Stubbing at the
 * transport keeps every line of the real parser in play and only removes the
 * socket — and the bodies it replies with are REAL captured responses
 * (tests/fixtures/geocode/), so one side of every
 * assertion still comes from the artefact rather than from the same head that
 * wrote the code.
 */

const FIXTURES = new URL("../fixtures/geocode/", import.meta.url);
const read = (name: string) => readFileSync(new URL(name, FIXTURES), "utf8");

/** Anything the stub was asked for that it has no captured answer to. */
export const unstubbedCalls: string[] = [];

type FetchArgs = Parameters<typeof fetch>;

/**
 * Install for the lifetime of a test file. Returns the restore function.
 *
 * Only geocoder hosts are intercepted; anything else falls through to the real
 * fetch, so this cannot silently disable an unrelated integration.
 */
export function stubGeocoders(): () => void {
  const realFetch = globalThis.fetch;

  const stub = (async (...args: FetchArgs): Promise<Response> => {
    const url = String(args[0] instanceof Request ? args[0].url : args[0]);

    if (url.includes("nominatim.openstreetmap.org")) {
      const q = decodeURIComponent(new URL(url).searchParams.get("q") ?? "").toLowerCase();
      // Athens is the case the international-address rule is written around; any
      // other place resolves to nothing, which is also a real Nominatim answer
      // (an empty array) and keeps the "no match" branch honest.
      const body = q.startsWith("athens") ? read("nominatim-athens-gr.json") : "[]";
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    }

    if (url.includes("api.postcodes.io")) {
      if (/SW1A%201AA|SW1A\+1AA|SW1A 1AA/i.test(url)) {
        return new Response(read("postcodesio-sw1a1aa.json"), { status: 200, headers: { "content-type": "application/json" } });
      }
      // N5 1AA really is terminated (retired December 1992) and postcodes.io
      // really does answer 404 for it. Replaying that rather than inventing a
      // success keeps the tests honest about a postcode they lean on heavily.
      return new Response(read("postcodesio-n51aa-terminated.json"), { status: 404, headers: { "content-type": "application/json" } });
    }

    unstubbedCalls.push(url);
    return realFetch(...args);
  }) as typeof fetch;

  globalThis.fetch = stub;
  return () => {
    globalThis.fetch = realFetch;
  };
}
