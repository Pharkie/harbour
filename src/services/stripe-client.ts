import Stripe from "stripe";

import { env } from "../lib/env.js";
import { isPreview } from "../lib/preview.js";
import { classifyKeyMode, parseStripeApiBase } from "../lib/stripe-keys.js";

// The Stripe client, and whether Stripe is configured. Every module that calls
// Stripe takes its client from here; services/stripe.ts re-exports both.

const SECRET_KEY = env("STRIPE_SECRET_KEY");

/**
 * 🛑 A LIVE KEY ON THE COMMITTEE BETA (HARBOUR_ENV=preview) IS TREATED AS NO KEY.
 * The beta runs test keys; a `sk_live_…` pasted into deploy/.env by mistake
 * would take real money from UAT testers. Dormant rather than fatal, so the beta
 * stays up and every paid flow refuses as it does with no key; the line below
 * logs it once at startup. `classifyKeyMode` is shared with
 * src/lib/stripe-keys.ts so the prefix rule has one copy.
 */
const LIVE_KEY_ON_PREVIEW = isPreview() && classifyKeyMode(SECRET_KEY) === "live";
const LIVE_KEY_ON_PREVIEW_MESSAGE =
  "🛑 STRIPE IS DORMANT: STRIPE_SECRET_KEY is a LIVE key and HARBOUR_ENV=preview, which is the committee beta. Real money would move. Replace it with the sk_test_… key from the Stripe Dashboard's Test mode and restart the app.";
if (LIVE_KEY_ON_PREVIEW) console.error(LIVE_KEY_ON_PREVIEW_MESSAGE);

/**
 * True while the committee beta runs a TEST key: before cut-over, when no card a
 * member adds could ever be charged. The welcome's card step then says cards
 * open at launch instead of asking for one. Read from the key, not
 * a new setting, so it turns itself off the moment the live key goes in.
 *
 * 🛑 The beta only (`isPreview`): dev and the test suites run test keys too, and
 * there the card step must still ask, or nothing would test it.
 */
export const cardsOpenAtLaunch = (): boolean => isPreview() && classifyKeyMode(SECRET_KEY) === "test";

/** Before launch: the same test as `cardsOpenAtLaunch`, named for what else it
 *  decides (the welcome email's preview box, lib/system-email-templates.ts). */
export const isBeforeLaunch = cardsOpenAtLaunch;

/** True once the Society's keys are in the environment. Gate UI flows on this. */
export const isStripeConfigured = (): boolean => Boolean(SECRET_KEY) && !LIVE_KEY_ON_PREVIEW;

/**
 * Where the client sends requests: unset in production and dev (Stripe's
 * defaults), a local stub in the e2e suite (playwright.config.ts). A malformed
 * value throws; see `parseStripeApiBase` in src/lib/stripe-keys.ts.
 */
const API_BASE = parseStripeApiBase(env("STRIPE_API_BASE"));

/**
 * 🛑 A REQUEST MADE WITH `maxNetworkRetries: 0` IS SENT ONCE, which the SDK
 * alone does not promise: it sends again, whatever the limit, when the first
 * try ends in a closed connection (ECONNRESET, EPIPE; `_shouldRetry` in its
 * RequestSender). For a refund that was made, the second answer could be a
 * "rate limited", read as a refusal. So those codes never reach it; with any
 * other limit it retries them as it did. (`?.` for the suites that stand a
 * fake in for the whole SDK; stripe-single-attempt.test.ts runs the real one.)
 */
const httpClient = () =>
  Stripe.createFetchHttpClient?.((url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    fetch(url, init).catch((e: Error & { code?: string }) => {
      throw e.code === "ECONNRESET" || e.code === "EPIPE" ? new Error(e.message, { cause: e }) : e;
    }),
  );

let _stripe: Stripe | null = null;
/** The lazily-constructed Stripe client. Throws if keys aren't configured. */
export function getStripe(): Stripe {
  if (LIVE_KEY_ON_PREVIEW) throw new Error(LIVE_KEY_ON_PREVIEW_MESSAGE);
  if (!SECRET_KEY) throw new Error("Stripe is not configured (STRIPE_SECRET_KEY missing)");
  if (!_stripe) _stripe = new Stripe(SECRET_KEY, { apiVersion: "2026-05-27.dahlia", httpClient: httpClient(), ...(API_BASE ?? {}) });
  return _stripe;
}
