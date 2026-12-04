import { afterEach, describe, expect, it, vi } from "vitest";

// Built in two parts so a secret scanner does not read the fixtures as live keys.
const SK_LIVE = ["sk", "live", "notarealkey"].join("_");
const RK_LIVE = ["rk", "live", "notarealkey"].join("_");
const SK_TEST = ["sk", "test", "notarealkey"].join("_");

/**
 * A LIVE STRIPE KEY ON THE COMMITTEE BETA IS NO KEY AT ALL.
 *
 * 🛑 THE SERVER REFUSES IT, NOT ONLY THE SCRIPTS. Both attended scripts refuse
 * a live key when `HARBOUR_ENV=preview`, and every one of these cases passes
 * for them; a server asking only `Boolean(SECRET_KEY)` would not, while
 * `deploy/docker-compose.yml` hands whatever is in `deploy/.env` straight to a
 * container whose `HARBOUR_ENV` defaults to `preview`. A `sk_live_…` pasted
 * there in a hurry would take real money from a UAT tester and lapse real
 * member records, with the two commands that would say so being ones somebody
 * runs by hand.
 *
 * 🛑 NOTHING HERE CONSTRUCTS A REAL STRIPE CLIENT. `stripe` is mocked, the keys
 * are obvious fakes, and the one test that reaches `getStripe()` is the test
 * that asserts it throws.
 *
 * The environment is read at MODULE SCOPE — once, when the process starts, which
 * is what makes the loud line a startup line — so each case resets the module
 * registry and imports again.
 */

vi.mock("stripe", () => {
  class FakeStripe {
    constructor(readonly key: string) {}
  }
  return { default: FakeStripe };
});

async function loadStripeService(env: { HARBOUR_ENV?: string; STRIPE_SECRET_KEY?: string }) {
  vi.resetModules();
  vi.unstubAllEnvs();
  // `undefined` deletes the variable rather than setting the string "undefined",
  // which is what a machine with no HARBOUR_ENV — every developer's — looks like.
  vi.stubEnv("HARBOUR_ENV", env.HARBOUR_ENV as string);
  vi.stubEnv("STRIPE_SECRET_KEY", env.STRIPE_SECRET_KEY as string);
  const loud = vi.spyOn(console, "error").mockImplementation(() => {});
  const mod = await import("../../src/services/stripe.js");
  return { mod, loud };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Stripe on the committee beta", () => {
  it("treats a live key as dormant when HARBOUR_ENV=preview", async () => {
    const { mod } = await loadStripeService({ HARBOUR_ENV: "preview", STRIPE_SECRET_KEY: SK_LIVE });
    expect(mod.isStripeConfigured()).toBe(false);
  });

  it("refuses to hand out a client for one, naming why", async () => {
    const { mod } = await loadStripeService({ HARBOUR_ENV: "preview", STRIPE_SECRET_KEY: SK_LIVE });
    expect(() => mod.getStripe()).toThrow(/LIVE key and HARBOUR_ENV=preview/);
  });

  it("says so once, loudly, at startup — the only place anybody would find it", async () => {
    const { loud } = await loadStripeService({ HARBOUR_ENV: "preview", STRIPE_SECRET_KEY: SK_LIVE });
    expect(loud).toHaveBeenCalledTimes(1);
    expect(String(loud.mock.calls[0]![0])).toMatch(/STRIPE IS DORMANT/);
  });

  it("catches a RESTRICTED live key too, which is what sharing the classifier buys", async () => {
    // `rk_live_…` is a live key that does not start with `sk_live_`. A
    // hand-copied prefix test would let it through; `classifyKeyMode` is the one
    // definition and both scripts have always read it.
    const { mod } = await loadStripeService({ HARBOUR_ENV: "preview", STRIPE_SECRET_KEY: RK_LIVE });
    expect(mod.isStripeConfigured()).toBe(false);
  });

  it("leaves a TEST key on the beta alone — that is the arrangement", async () => {
    // Test-mode keys work on the beta, so cards and renewals can be exercised
    // with Stripe's test cards before UAT.
    const { mod, loud } = await loadStripeService({ HARBOUR_ENV: "preview", STRIPE_SECRET_KEY: SK_TEST });
    expect(mod.isStripeConfigured()).toBe(true);
    expect(loud).not.toHaveBeenCalled();
  });

  it("is silent, and dormant, when the beta has no key at all", async () => {
    const { mod, loud } = await loadStripeService({ HARBOUR_ENV: "preview" });
    expect(mod.isStripeConfigured()).toBe(false);
    expect(loud).not.toHaveBeenCalled();
  });
});

describe("Stripe anywhere that is not the beta", () => {
  it("accepts a live key where a live key belongs — go-live is not blocked by this", async () => {
    const { mod, loud } = await loadStripeService({ STRIPE_SECRET_KEY: SK_LIVE });
    expect(mod.isStripeConfigured()).toBe(true);
    expect(loud).not.toHaveBeenCalled();
  });

  it("accepts one under any other HARBOUR_ENV — `preview` is the only name that means the beta", async () => {
    const { mod } = await loadStripeService({ HARBOUR_ENV: "production", STRIPE_SECRET_KEY: SK_LIVE });
    expect(mod.isStripeConfigured()).toBe(true);
  });
});
