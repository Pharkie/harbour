// Vitest setup. Ensures DATABASE_URL exists so importing the db client / service
// modules doesn't throw. Unit tests exercise pure logic (e.g. authorization) and
// never open a connection; integration tests that hit Postgres set a real URL.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

process.env.DATABASE_URL ||= "postgres://test:test@localhost:5432/harbour_test";

// 🛑 A SMALL POOL PER TEST WORKER. Several runs share one Postgres, whose
// connection limit they can exhaust together ("sorry, too many clients
// already"), and postgres.js takes up to 10 per process. Files run one at a
// time, so this is all a run needs; a test that needs more in flight at once
// sets it for itself.
process.env.DB_POOL_MAX ||= "3";

// 🛑 UPLOADS GO TO SCRATCH. services/storage.ts falls back to /data/uploads,
// the box's volume, and `bun run test` does not load .env: without this a test
// that stores a file fails with EROFS or writes outside the checkout. A value
// already set (CI, the gate) wins.
process.env.STORAGE_DIR ||= join(tmpdir(), "harbour-test-uploads", createHash("sha1").update(process.cwd()).digest("hex").slice(0, 8));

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
