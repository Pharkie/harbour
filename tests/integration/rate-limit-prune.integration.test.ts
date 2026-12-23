import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The daily housekeeping deletes rate-limit counters whose window is long over:
// the directory's per-IP keys add one row per visitor, and an address is not
// kept past its use. A counter still inside the longest window (a day) stays.
describe.skipIf(!hasDb)("pruning expired rate-limit counters (integration)", () => {
  beforeEach(async () => resetDb());
  afterAll(async () => resetDb());

  it("deletes counters older than two days, keeping the yearly ones", async () => {
    const db = await getTestDb();
    const { rateLimits } = await import("../../src/db/schema/index.js");
    const { pruneExpiredLimits } = await import("../../src/services/rate-limit.js");
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3600 * 1000);
    await db.insert(rateLimits).values([
      { key: "directory-profile:203.0.113.9", count: 4, windowStart: hoursAgo(72) },
      { key: "welcome-resend:someone", count: 2, windowStart: hoursAgo(23) },
      { key: "yearly:told", count: 1, windowStart: hoursAgo(72) },
      { key: "login:198.51.100.1", count: 1, windowStart: hoursAgo(0) },
    ]);

    expect(await pruneExpiredLimits()).toBe(1);
    const left = (await db.select({ key: rateLimits.key }).from(rateLimits)).map((r) => r.key).sort();
    expect(left).toEqual(["login:198.51.100.1", "welcome-resend:someone", "yearly:told"]);
  });
});
