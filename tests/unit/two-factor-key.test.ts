// A malformed key is set BEFORE the service module loads, so the module-level key
// parse runs against it. The module must refuse to load (fail closed) rather than
// silently fall back to storing secrets in the clear.
//
// 🛑 AND IT IS PUT BACK AFTERWARDS. `isolate: true` (vitest.config.ts) gives
// this file its own process, so the write dies with it and the restore is a
// no-op. It is here because that isolation is the only thing containing it,
// and turning isolation off would save time on every gate: under
// `isolate: false` every unit file shares one `process.env`, a malformed key
// left here is read AT MODULE LOAD by src/services/secret-box.ts, and any
// later file importing src/services/extensions.ts then fails to COLLECT with
// "TWO_FACTOR_KEY is set but not 32 bytes" — flakily, because whether it
// fails depends on running after this file. `vi.resetModules()` goes with it
// so the next importer re-evaluates against the restored value rather than
// reusing this file's poisoned graph. What else stands in the way of
// `isolate: false` is in vitest.config.ts.
const ORIGINAL_TWO_FACTOR_KEY = process.env.TWO_FACTOR_KEY;
process.env.TWO_FACTOR_KEY = "this-is-not-a-valid-32-byte-key";

import { afterAll, describe, expect, it, vi } from "vitest";

afterAll(() => {
  if (ORIGINAL_TWO_FACTOR_KEY === undefined) delete process.env.TWO_FACTOR_KEY;
  else process.env.TWO_FACTOR_KEY = ORIGINAL_TWO_FACTOR_KEY;
  vi.resetModules();
});

describe("TWO_FACTOR_KEY validation (fail loudly)", () => {
  it("refuses to load the service when the key is set but malformed", async () => {
    await expect(import("../../src/services/two-factor.js")).rejects.toThrow(/32 bytes/);
  });
});
