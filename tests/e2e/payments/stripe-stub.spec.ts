import { expect, test } from "@playwright/test";

import { STRIPE_STUB_CONTROL_PATH, stripeStubUrl } from "../_stripe-stub-url";
import { mailbox } from "../../../src/lib/org";

// 🛑 THE PAYMENTS SERVER MAY NOT REACH api.stripe.com, AND THIS PROVES IT BY
// TRYING.
//
// `playwright.config.ts` gives this project's server a fake key
// (`sk_test_e2e_never_called`) because whole surfaces render only when
// `isStripeConfigured()` is true, so the CHOICE OF FIXTURES must not be all
// that stops a spec pressing through to a real request. "The key is fake, so
// Stripe would 401 it" is a fact about Stripe's authentication rather than
// about this repository: the press still makes a DNS-resolved, TLS-terminated
// request to a third party, and protects nothing on a machine that happens to
// have a working key in its environment.
//
// 🛑 AND THE CALL IS GENUINELY REACHABLE, which is why this spec exists rather
// than a comment. `src/db/seed.ts` gives `uk-member` a `stripePriceId` on
// purpose — it is the only way this project gets a priced tier at all — and the
// seeded `abandoned@` member has exactly one membership, `pending` / `auto` with
// no `startedAt` and no subscription, which is precisely what `isAbandonedJoin`
// answers true to. So a join POST for that address and that tier passes every
// guard in `startJoin` and lands on `checkout.sessions.create`.
//
// 🛑 IT ALSO LEAVES NOTHING BEHIND, and that is the reason this address was
// chosen over a fresh one. `startJoin`'s abandoned-join branch WRITES NOTHING —
// no member, no credential, no membership row, no consent (see the long note
// there) — so this spec needs no cleanup at all rather than a `finally` that a
// timed-out run would skip. The stub's own log is the only state it makes, and
// it clears that at the START, per tests/e2e/CLAUDE.md.

type StubRequest = { method: string; path: string; at: string };

const control = `${stripeStubUrl()}${STRIPE_STUB_CONTROL_PATH}`;

test("a join that reaches Stripe reaches the STUB, not the network", async ({ page, baseURL }) => {
  // Arrange at the start: a reused stub from an abandoned run would otherwise
  // hand this spec somebody else's evidence.
  const cleared = await page.request.delete(control);
  expect(cleared.ok(), "the Stripe stub answers its control path — is it running?").toBe(true);

  const res = await page.request.post("/api/membership/join", {
    form: {
      tierSlug: "uk-member",
      firstName: "Ruth",
      lastName: "Calder",
      // The seeded abandoned checkout. Resuming it writes nothing.
      email: mailbox("abandoned"),
      // Never written on this branch — the password of an existing record is
      // left alone — but `startJoin` validates it before it knows that, so it
      // has to clear the length rule.
      password: "a few words you will remember",
    },
    // Astro's checkOrigin refuses a form POST without one, and the refusal is a
    // 403 that reads exactly like the route being broken.
    headers: { origin: baseURL! },
    maxRedirects: 0,
  });
  // 🛑 THE STATUS IS NOT PINNED HERE. This spec's subject is where the request
  // went; what the route ANSWERS to a Stripe failure is
  // `join-payment-unavailable.spec.ts` next door, which pins the 303 and the
  // sentence and the absent account. Two specs asserting one answer is how a fix
  // turns into two red runs in unrelated files.
  expect(res.status(), "the join route answered something — the request was made").toBeGreaterThan(0);

  const seen = (await (await page.request.get(control)).json()) as { requests: StubRequest[] };

  // 🛑 THE ASSERTION IS ON THE STUB'S LOG, NOT ON THE SPEC GOING RED. A failed
  // Stripe call fails the same way whoever refused it — the whole point is to
  // show the request arrived HERE. "It went red" is not evidence of where it
  // went.
  expect(seen.requests.map((r) => `${r.method} ${r.path}`), "the Checkout Session request must land on the local stub, and nowhere else").toContain(
    "POST /v1/checkout/sessions",
  );
});

test("the stub refuses in Stripe's own shape, so a client that reaches it fails loudly", async ({ page }) => {
  // The envelope is what makes the failure legible: stripe-node builds a
  // StripeInvalidRequestError out of `error.type` and puts `error.message` on
  // the thrown error, so this sentence is what a red run ends up quoting.
  const res = await page.request.post(`${stripeStubUrl()}/v1/anything`, { data: {} });
  expect(res.status()).toBe(400);
  const body = (await res.json()) as { error: { type: string; code: string; message: string } };
  expect(body.error.type).toBe("invalid_request_error");
  expect(body.error.code).toBe("harbour_e2e_stripe_stub");
  expect(body.error.message).toContain("reached the Stripe stub");
});
