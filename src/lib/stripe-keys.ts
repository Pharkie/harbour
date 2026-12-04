/**
 * Which side of Stripe's test/live divide a key belongs to.
 *
 * In `src/lib/` because the app and the attended scripts ask the same
 * question: `getStripe()` treats a live key on the committee beta as no key,
 * and `bun run stripe:check` / `stripe:setup` refuse one. One copy of the
 * prefix rule, so it cannot disagree with itself.
 *
 * Client-safe and pure (no environment, no Stripe client, no I/O), so it is
 * importable from `src/services/stripe.ts` and `scripts/lib/stripe-check.ts`
 * alike; the scripts re-export it under their own names.
 */

/** Which side of Stripe's test/live divide a key belongs to. */
export type KeyMode = "test" | "live" | "unknown";

/**
 * Which mode a secret key belongs to, from its prefix alone.
 *
 * 🛑 PREFIX FIRST, BEFORE ANY NETWORK CALL, and that ordering is the safety
 * property rather than an optimisation: a refusal has to happen before anything
 * authenticates as somebody's live account, not after. The scripts then compare
 * Stripe's own answer (`livemode` on a returned object) against it — one side of
 * the assertion derived from the real artefact, per the reality-check rule —
 * which is what catches a restricted key whose prefix we cannot read.
 *
 * `sk_` and `rk_` (restricted) both carry the mode. Anything else is `unknown`
 * and has to be settled by asking Stripe.
 */
export function classifyKeyMode(key: string | null | undefined): KeyMode {
  if (!key) return "unknown";
  if (/^(sk|rk)_test_/.test(key)) return "test";
  if (/^(sk|rk)_live_/.test(key)) return "live";
  return "unknown";
}

/** Where the Stripe client should send its requests, as the client's own options. */
export type StripeApiBase = { host: string; port: string; protocol: "http" | "https" };

/**
 * An override for the Stripe API's address, parsed from a URL.
 *
 * 🛑 THE E2E SUITE POINTS THE CLIENT AT A LOCAL STUB, so no spec can reach
 * api.stripe.com: `playwright.config.ts` runs a second app server with a fake
 * `sk_test_…` key so the payments surfaces render, and only the stub makes
 * "no real request" a property of the suite rather than of the fixtures.
 *
 * 🛑 A MALFORMED VALUE THROWS RATHER THAN FALLING BACK: null on a typo would
 * put the client back on api.stripe.com, silently. Unset is the only way to
 * ask for the default.
 *
 * 🛑 LOOPBACK ONLY, IN EVERY ENVIRONMENT. This redirects every Stripe call
 * (secret key, customer emails, card details, refunds) at whatever host it
 * names, so `STRIPE_API_BASE=http://collector.example/` in `deploy/.env` would
 * send the live secret key there. The only use is a stub the test run started
 * itself (`tests/e2e/_stripe-stub-url.ts`: `http://127.0.0.1:<DEV_PORT+10000>`),
 * so anything else is refused loudly.
 *
 * The three fields are the stripe-node client's own option names (`host`,
 * `port`, `protocol` on `StripeConfig`, `stripe/esm/lib.d.ts`), defaulting to
 * `api.stripe.com:443`.
 */
export function parseStripeApiBase(value: string | null | undefined): StripeApiBase | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`STRIPE_API_BASE is not a URL: ${value}. Unset it to use api.stripe.com; a malformed value is not a way to ask for the default.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`STRIPE_API_BASE must be http:// or https://, not ${url.protocol} (${value}).`);
  }
  if (!isLoopbackHost(url.hostname)) {
    throw new Error(
      `STRIPE_API_BASE must be a loopback address — it redirects every Stripe call, including the secret key, and ${url.hostname} is somewhere else. Unset it to use api.stripe.com; the e2e stub is on 127.0.0.1 (tests/e2e/_stripe-stub-url.ts). Given: ${value}`,
    );
  }
  const protocol = url.protocol === "http:" ? "http" : "https";
  return { host: url.hostname, port: url.port || (protocol === "http" ? "80" : "443"), protocol };
}

/**
 * This machine, and nowhere else.
 *
 * The whole of 127.0.0.0/8 rather than just 127.0.0.1, because a stub may be
 * bound anywhere in it; `localhost` because that is how a person writes it; and
 * `[::1]` because that is the hostname WHATWG gives back for the IPv6 loopback
 * literal. A NAME that merely resolves to loopback is not accepted — it is not
 * this machine, it is a promise about DNS.
 */
function isLoopbackHost(hostname: string): boolean {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const quad = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  return quad !== null && quad.slice(1).every((p) => Number(p) <= 255) && quad[1] === "127";
}
