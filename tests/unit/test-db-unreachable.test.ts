import { afterEach, describe, expect, it, vi } from "vitest";

/** A skipped integration suite exits 0, so only an explicit opt-in may skip it
 *  (tests/integration/helpers.ts). Port 1 refuses at once. */
async function fresh(env: { SKIP_DB_TESTS?: string; REQUIRE_TEST_DB?: string }) {
  vi.resetModules();
  vi.stubEnv("TEST_DATABASE_URL", "postgres://nobody:not-shown@127.0.0.1:1/none");
  vi.stubEnv("SKIP_DB_TESTS", env.SKIP_DB_TESTS ?? "");
  vi.stubEnv("REQUIRE_TEST_DB", env.REQUIRE_TEST_DB ?? "");
  return (await import("../integration/helpers.js")).testDbAvailable;
}

afterEach(() => vi.unstubAllEnvs());

describe("an unreachable test database", () => {
  it("fails the run, without printing the password", async () => {
    const available = await fresh({});
    await expect(available()).rejects.toThrow(/unreachable/);
    await expect(available()).rejects.not.toThrow(/not-shown/);
  });

  it("skips only when asked to", async () => {
    await expect((await fresh({ SKIP_DB_TESTS: "1" }))()).resolves.toBe(false);
  });

  it("fails under REQUIRE_TEST_DB whatever else is set", async () => {
    await expect((await fresh({ SKIP_DB_TESTS: "1", REQUIRE_TEST_DB: "1" }))()).rejects.toThrow(/unreachable/);
  });
});
