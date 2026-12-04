import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Before cut-over the welcome's card step asks for no card: the
 * committee beta runs a TEST key, and a card added there could never be
 * charged. It is read from the key, so the live key turns the card form back
 * on with no setting to remember, and it is the beta's alone: dev and the
 * suites run test keys too, and the card step must still ask there.
 *
 * `stripe-client.ts` reads the key when it loads, hence a fresh import each.
 */
async function opensAtLaunch(env: { HARBOUR_ENV?: string; STRIPE_SECRET_KEY?: string }): Promise<boolean> {
  vi.resetModules();
  vi.stubEnv("HARBOUR_ENV", env.HARBOUR_ENV ?? "");
  vi.stubEnv("STRIPE_SECRET_KEY", env.STRIPE_SECRET_KEY ?? "");
  const { cardsOpenAtLaunch } = await import("../../src/services/stripe-client.js");
  return cardsOpenAtLaunch();
}

describe("cardsOpenAtLaunch", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is on for the committee beta with a test key", async () => {
    expect(await opensAtLaunch({ HARBOUR_ENV: "preview", STRIPE_SECRET_KEY: "sk_test_abc" })).toBe(true);
    expect(await opensAtLaunch({ HARBOUR_ENV: "preview", STRIPE_SECRET_KEY: "rk_test_abc" })).toBe(true);
  });

  it("turns itself off with the live key at cut-over", async () => {
    expect(await opensAtLaunch({ HARBOUR_ENV: "production", STRIPE_SECRET_KEY: "sk_live_abc" })).toBe(false);
  });

  it("is off where the suites and dev run a test key, so the card step still asks there", async () => {
    expect(await opensAtLaunch({ STRIPE_SECRET_KEY: "sk_test_e2e_never_called" })).toBe(false);
  });

  it("is off with no key at all", async () => {
    expect(await opensAtLaunch({ HARBOUR_ENV: "preview" })).toBe(false);
  });
});
