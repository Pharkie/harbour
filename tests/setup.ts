// Vitest setup. Ensures DATABASE_URL exists so importing the db client / service
// modules doesn't throw. Unit tests exercise pure logic (e.g. authorization) and
// never open a connection; integration tests that hit Postgres set a real URL.
import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

process.env.DATABASE_URL ||= "postgres://test:test@localhost:5432/harbour_test";

// 🛑 NO ONE-SECOND GATE INSIDE THE SUITE. services/geocode.ts spaces live
// Nominatim requests a second apart because OpenStreetMap's usage policy says
// so — but nothing here talks to OpenStreetMap: the geocoders are stubbed
// (tests/integration/geocode-stub.ts) or answered from geocode_cache, so there
// is no traffic to be polite about. Left at its default it would add a real
// second to every geocoding test, inside `beforeEach` hooks that time out at
// ten, which on a loaded machine is a failure that looks like a product bug.
//
// An env write, deliberately, and NOT an import: importing the service would
// pull in src/db/client.js here, and that module reads DATABASE_URL once at
// module load — before tests/integration/helpers.ts has pointed it at the test
// database. Every integration test would then talk to the placeholder above.
//
// The tests that mean to exercise the spacing set this back for themselves.
process.env.NOMINATIM_MIN_INTERVAL_MS ||= "0";

// No suite asks Have I Been Pwned (services/breached-passwords.ts). The tests
// that mean to exercise the check stub `fetch` and unset this for themselves.
process.env.HIBP_RANGE_URL ||= "off";

// 🛑 PATH WITHOUT REPEATS OR MISSING DIRECTORIES, ORDER KEPT. Node spawns a bare
// name (`git`, `bash`, `bun`) by trying each PATH entry in turn, at several
// milliseconds an attempt on macOS. `bunx vitest` hands the worker about 37
// entries, more than half of them repeats or `node_modules/.bin` directories
// that do not exist, eight of those ahead of /bin; trimming them takes about a
// quarter off the unit suite. A repeat or a missing directory can never supply
// a binary, so no name resolves differently. A relative entry is kept: it
// names a directory under the child's cwd, not this one's.
const isDirectory = (dir: string): boolean => {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
};
process.env.PATH = [...new Set((process.env.PATH ?? "").split(delimiter))]
  .filter((dir) => !isAbsolute(dir) || isDirectory(dir))
  .join(delimiter);

// 🛑 NEVER THE MAC'S REAL LOAD BOARD. Every waiter the suite runs through
// gate-queue.ts `waitTurn` writes a file in ~/.claude/machine-load/waiting/,
// which the other fleet on this Mac reads and yields to
// (scripts/lib/machine-waiting.ts): a fixture's made-up pid with an hour-old
// `enqueuedAt` there would hold that fleet's queue. So the suite's board is a
// directory of its own, made only when something writes to it. A test that
// means a particular directory passes it.
process.env.HARBOUR_MACHINE_LOAD_DIR ||= join(tmpdir(), `harbour-suite-machine-load-${process.pid}`);
