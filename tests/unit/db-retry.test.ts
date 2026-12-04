import { describe, expect, it } from "vitest";

import { isUniqueViolation, withUniqueRetry } from "../../src/services/db-retry";

// Drizzle wraps the driver error, so a real unique violation arrives as a wrapper
// with the PostgresError (code 23505) on `.cause`.
const wrapped = (code: string) => Object.assign(new Error("query failed"), { cause: Object.assign(new Error("pg"), { code }) });

describe("isUniqueViolation", () => {
  it("detects 23505 directly on the error", () => {
    expect(isUniqueViolation(Object.assign(new Error("x"), { code: "23505" }))).toBe(true);
  });
  it("detects 23505 on the .cause chain (Drizzle wrapping)", () => {
    expect(isUniqueViolation(wrapped("23505"))).toBe(true);
  });
  it("is false for other Postgres errors", () => {
    expect(isUniqueViolation(wrapped("23503"))).toBe(false); // FK violation
    expect(isUniqueViolation(new Error("nope"))).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
  });
});

describe("withUniqueRetry", () => {
  it("returns the first success without retrying", async () => {
    let calls = 0;
    const out = await withUniqueRetry(async (n) => {
      calls++;
      return n;
    });
    expect(out).toBe(0);
    expect(calls).toBe(1);
  });

  it("retries on a unique violation then succeeds, passing the attempt number", async () => {
    const seen: number[] = [];
    const out = await withUniqueRetry(async (n) => {
      seen.push(n);
      if (n < 2) throw wrapped("23505");
      return "ok";
    });
    expect(out).toBe("ok");
    expect(seen).toEqual([0, 1, 2]);
  });

  it("propagates a non-unique error immediately (no retry)", async () => {
    let calls = 0;
    await expect(
      withUniqueRetry(async () => {
        calls++;
        throw wrapped("23503");
      }),
    ).rejects.toMatchObject({ message: "query failed" });
    expect(calls).toBe(1);
  });

  it("gives up after `tries` unique violations and throws the last", async () => {
    let calls = 0;
    await expect(
      withUniqueRetry(async () => {
        calls++;
        throw wrapped("23505");
      }, 3),
    ).rejects.toBeTruthy();
    expect(calls).toBe(3);
  });
});
