/**
 * THE STRIPE THAT THE E2E SUITE IS ALLOWED TO REACH.
 *
 * 🛑 WHY: WITHOUT IT, THE PAYMENTS SERVER COULD TALK TO api.stripe.com BY
 * MECHANISM, and only the choice of fixtures would stop it.
 * `playwright.config.ts` starts a second app server with
 * `STRIPE_SECRET_KEY: 'sk_test_e2e_never_called'` because whole surfaces — the
 * event booking panel, its donation control, the join button — render only when
 * `isStripeConfigured()` is true. The key is fake, so a request that got out
 * would come back 401 and the spec would go red anyway — but that rests on
 * Stripe's authentication rather than on anything in this repository, makes a
 * real DNS-resolved, TLS-terminated request to a third party on every gate that
 * trips it, and offers no protection at all to a spec written later on a
 * machine that happens to have a working key in its environment.
 *
 * 🛑 AND THE SUITE REALLY CAN REACH THE CALL. `src/db/seed.ts` gives the
 * `uk-member` tier a `stripePriceId` on purpose — it is the only way to arrange
 * a priced tier for the payments project — so a join POST for that tier passes
 * every guard in `startJoin` and lands on `checkout.sessions.create`.
 * `payments/stripe-stub.spec.ts` does it deliberately.
 *
 * So: every path answers **400 with Stripe's own error envelope**, naming this
 * file. A spec that presses through to Stripe fails LOUDLY and locally,
 * with "reached the Stripe stub" in the message, instead of failing distantly
 * on somebody else's authentication check.
 *
 * The one exception is the control path below, which no Stripe SDK will ever
 * ask for and which is how a spec proves the request arrived HERE rather than
 * merely proves it failed. "It went red" is not evidence of where it went.
 *
 * Run by `playwright.config.ts` as a third `webServer`, under Bun:
 *
 *     bun tests/e2e/_stripe-stub.ts --port <n>
 */

const CONTROL_PATH = "/__harbour_stub/requests";

/** One line of the log: enough to say WHICH Stripe call a spec reached. */
export type StubRequest = { method: string; path: string; at: string };

const seen: StubRequest[] = [];

const portArg = process.argv.indexOf("--port");
const port = Number(portArg >= 0 ? process.argv[portArg + 1] : "") || 0;
if (!port) {
  console.error("!! _stripe-stub.ts needs --port <n>. playwright.config.ts passes it.");
  process.exit(1);
}

/**
 * Stripe's error envelope, as the SDK expects to parse it.
 *
 * Shaped from the real thing rather than from memory: `stripe/cjs/Error.js`
 * builds a `StripeInvalidRequestError` from `body.error` when `type` is
 * `invalid_request_error`, and puts `message` on the thrown error. So the
 * sentence below is what a spec, a server log and a red run all end up quoting
 * — which is why it says where the request went and what to do about it rather
 * than merely refusing.
 */
const refusal = (method: string, path: string) => ({
  error: {
    type: "invalid_request_error",
    code: "harbour_e2e_stripe_stub",
    message: `Harbour e2e: reached the Stripe stub (${method} ${path}). Nothing in the e2e suite may call Stripe — this request would have gone to api.stripe.com. Either the spec should not reach a Stripe call, or the surface under test needs a fixture instead. See tests/e2e/_stripe-stub.ts.`,
  },
});

Bun.serve({
  port,
  // 🛑 LOOPBACK ONLY. Nine sessions share this machine; a stub bound to every
  // interface is another session's stub, and a log two runs are writing into
  // proves nothing to either of them.
  hostname: "127.0.0.1",
  fetch(req) {
    const url = new URL(req.url);

    if (url.pathname === CONTROL_PATH) {
      // DELETE clears the log, so a spec can arrange its own precondition rather
      // than reason about what earlier specs left — the house rule in
      // tests/e2e/CLAUDE.md, applied to this process's memory.
      if (req.method === "DELETE") {
        seen.length = 0;
        return Response.json({ ok: true, requests: [] });
      }
      return Response.json({ ok: true, requests: seen });
    }

    seen.push({ method: req.method, path: url.pathname, at: new Date().toISOString() });
    const body = refusal(req.method, url.pathname);
    // Printed as well as recorded: a spec that never reads the log still leaves
    // the evidence in the webServer output Playwright captures.
    console.error(`stripe-stub: ${body.error.message}`);
    return Response.json(body, { status: 400 });
  },
});

console.log(`stripe-stub listening on http://127.0.0.1:${port} — every path 400s except ${CONTROL_PATH}`);
