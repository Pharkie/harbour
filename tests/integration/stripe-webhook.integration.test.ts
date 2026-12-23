import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, paidFor, resetDb, testDbAvailable } from "./helpers.js";

// 🛑 THE SINGLE ENTRY POINT FOR EVERY SETTLEMENT, AND IT HAD NO TEST OF ANY KIND.
//
// `src/pages/api/stripe/webhook.ts` is where every pound the Society takes turns
// into a row: a settled contribution, an activated membership, a renewal, a
// cancellation. Nothing in `tests/` imported it and nothing referenced
// `verifyWebhookEvent`. `planSettlement` is exhaustively unit-tested and
// `applySettlement` is exercised through the services — but the ROUTE between
// them, which decides what Stripe is told, was never run.
//
// 🛑 WHAT THE ROUTE DECIDES IS WHETHER A RETRY CAN EVER HELP, and that is the
// reason this file exists rather than more planner tests. Stripe retries any
// non-2xx for three days:
//
//   400 — terminal. The retry would re-send the same bytes and fail identically,
//         so answering 400 to a transient fault DISCARDS the payment's
//         settlement silently, and the money is in the bank with no row for it.
//   500 — transient. Answering 500 to a permanent fault makes Stripe redeliver
//         the same doomed event for three days.
//
// Both mistakes are invisible from inside Harbour. Only the status code says
// which one the route believes it is in, so each branch below asserts the code.
//
// ── the signature is verified FOR REAL ──────────────────────────────────────
// The Stripe SDK is faked so no test can move money, but the fake delegates
// `webhooks` to the genuine implementation off the real module, and the headers
// below are minted with the real `Stripe.webhooks.generateTestHeaderString`.
// A doubled signature check is not a signature check: it would pass over a route
// that had stopped verifying at all, which is the one failure here that lets
// anybody on the internet activate a membership.
const created: unknown[] = [];

vi.mock("stripe", async (importActual) => {
  const actual = await importActual<typeof import("stripe")>();
  class FakeStripe {
    // The real SDK's error class hangs off the default export and
    // `cancelOneMandate` does `err instanceof Stripe.errors.StripeError` inside a
    // catch — without this the fake throws a TypeError out of the handler.
    static errors = actual.default.errors;
    // 🛑 THE GENUINE WEBHOOK NAMESPACE. `Stripe.initialize()` runs at module
    // scope in stripe@22 (esm/stripe.esm.node.js:619) and assigns
    // `Stripe.webhooks`, so this is the same HMAC verification production runs —
    // `constructEvent` here really does reject a forged signature.
    webhooks = actual.default.webhooks;
    // Settlement asks what is already refunded on the charge: nothing here.
    paymentIntents = { retrieve: async () => ({ latest_charge: { amount_refunded: 0 } }) };
    checkout = {
      sessions: {
        create: async (params: unknown) => {
          created.push(params);
          return { id: "cs_fake", url: "https://checkout.stripe.test/session" };
        },
      },
    };
    subscriptions = {
      retrieve: async (id: string) => ({ id, status: "active", items: { data: [{ id: "si_1", price: { id: "price_uk" } }] } }),
      update: async (id: string) => ({ id }),
      cancel: async (id: string) => ({ id, status: "canceled" }),
    };
  }
  return { default: FakeStripe };
});

const WEBHOOK_SECRET = "whsec_harbour_fake_secret";
const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("POST /api/stripe/webhook (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let route: typeof import("../../src/pages/api/stripe/webhook.js");
  /** The real SDK, for minting signatures the route must actually accept. */
  let RealStripe: typeof import("stripe").default;

  /** Drive the route the way Astro does. It only uses `request`. */
  const post = (body: string, headers: Record<string, string> = {}) =>
    route.POST({
      request: new Request("http://localhost/api/stripe/webhook", { method: "POST", body, headers }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);

  /** A genuinely signed delivery of `payload`, exactly as Stripe sends it. */
  const signed = (payload: string) =>
    post(payload, {
      "content-type": "application/json",
      "stripe-signature": RealStripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET }),
    });

  beforeAll(async () => {
    // Both read into module-level consts at import (src/services/stripe.ts:29-30),
    // so they are stubbed BEFORE the first dynamic import — and stubbed rather
    // than assigned, so the unstub below cannot leak a configured Stripe into
    // whichever file this worker runs next.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", WEBHOOK_SECRET);
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    route = await import("../../src/pages/api/stripe/webhook.js");
    RealStripe = (await vi.importActual<typeof import("stripe")>("stripe")).default;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    created.length = 0;
  });

  /** A pending £45 event ticket, waiting for the webhook that settles it. */
  async function pendingTicket(): Promise<string> {
    const [c] = await db
      .insert(schema.contributions)
      .values({ type: "event_ticket", amountPennies: 4500, status: "pending" })
      .returning({ id: schema.contributions.id });
    return c!.id;
  }

  const sessionCompleted = async (contributionId: string, extra: Record<string, unknown> = {}) => {
    const also = (extra.metadata as { alsoContributionIds?: string } | undefined)?.alsoContributionIds;
    return JSON.stringify({
      id: "evt_test_1",
      type: "checkout.session.completed",
      data: { object: { mode: "payment", payment_status: "paid", metadata: { contributionId }, payment_intent: "pi_settled_1", ...(await paidFor([contributionId, ...(also ? [also] : [])])), ...extra } },
    });
  };

  const statusOf = async (id: string) => {
    const [row] = await db
      .select({ status: schema.contributions.status, pi: schema.contributions.stripePaymentIntentId })
      .from(schema.contributions)
      .where(eq(schema.contributions.id, id));
    return row!;
  };

  // ── the honest refusals ────────────────────────────────────────────────────

  it("refuses with 503 while Stripe is dormant, before reading the body", async () => {
    // 🛑 THE DORMANT ANSWER NEEDS ITS OWN MODULE, because the key is captured at
    // import. Reset and re-import with the stub lifted, then put it back — the
    // rest of the file depends on the configured module.
    vi.resetModules();
    vi.stubEnv("STRIPE_SECRET_KEY", "");
    const dormant = await import("../../src/pages/api/stripe/webhook.js");
    const res = await dormant.POST({
      request: new Request("http://localhost/api/stripe/webhook", { method: "POST", body: "{}" }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);
    // 503, not 400: nothing is wrong with the delivery. Harbour is not ready for
    // it, and 503 is the one answer that says "come back" rather than "never
    // again" — a 400 here would make Stripe give up on a real payment.
    expect(res.status).toBe(503);
    expect(await res.text()).toBe("Stripe not configured");

    vi.resetModules();
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    route = await import("../../src/pages/api/stripe/webhook.js");
  });

  it("refuses an unsigned delivery with 400", async () => {
    const res = await post(await sessionCompleted(await pendingTicket()), { "content-type": "application/json" });
    expect(res.status).toBe(400);
    expect(await res.text()).toBe("Missing stripe-signature");
  });

  it("refuses a FORGED signature with 400, and settles nothing", async () => {
    // The assertion that matters in this file. Without it, a route that had
    // stopped verifying would pass every other test here — and anybody who could
    // guess a contribution id could mark it paid.
    const id = await pendingTicket();
    const res = await post(await sessionCompleted(id), {
      "content-type": "application/json",
      "stripe-signature": "t=1756900000,v1=0000000000000000000000000000000000000000000000000000000000000000",
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/^Webhook error: /);
    expect((await statusOf(id)).status).toBe("pending");
  });

  it("refuses a signature minted with the WRONG secret", async () => {
    // A real signature over the real bytes — just not ours. This is the shape an
    // endpoint misconfiguration takes (the beta's secret pasted into prod, or the
    // reverse), and it must not settle anything.
    const id = await pendingTicket();
    const payload = await sessionCompleted(id);
    const res = await post(payload, {
      "content-type": "application/json",
      "stripe-signature": RealStripe.webhooks.generateTestHeaderString({ payload, secret: "whsec_someone_elses_endpoint" }),
    });
    expect(res.status).toBe(400);
    expect((await statusOf(id)).status).toBe("pending");
  });

  // ── the settlement ─────────────────────────────────────────────────────────

  it("settles the contribution named by a validly signed session, and says so", async () => {
    const id = await pendingTicket();
    const res = await signed(await sessionCompleted(id));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ type: "checkout.session.completed", settlement: "settle_contribution", changed: 1 });

    const row = await statusOf(id);
    expect(row.status).toBe("succeeded");
    // The payment intent is what a later refund is issued against, so a
    // settlement that flipped the status and dropped the intent would look right
    // and be unrefundable.
    expect(row.pi).toBe("pi_settled_1");
  });

  it("answers 200 to a REDELIVERY without settling twice", async () => {
    // Stripe redelivers on any timeout, and its own retry is the recovery this
    // route is built around. `changed: 0` is how the second delivery reports that
    // it found the work already done — a non-2xx here would put Stripe into a
    // three-day retry over a payment that is fully settled.
    const id = await pendingTicket();
    const payload = await sessionCompleted(id);
    expect((await (await signed(payload)).json()).changed).toBe(1);
    const second = await signed(payload);
    expect(second.status).toBe(200);
    expect((await second.json()).changed).toBe(0);
  });

  it("settles the companion contributions that rode the same payment", async () => {
    // An event ticket with a donation added is TWO rows and one payment. The
    // companion ids travel in metadata; if the route drops them the gift sits
    // `pending` for ever while the money is in the bank.
    const ticket = await pendingTicket();
    const [gift] = await db
      .insert(schema.contributions)
      .values({ type: "donation", amountPennies: 1000, status: "pending" })
      .returning({ id: schema.contributions.id });

    const res = await signed(await sessionCompleted(ticket, { metadata: { contributionId: ticket, alsoContributionIds: gift!.id } }));
    expect(res.status).toBe(200);
    expect((await statusOf(ticket)).status).toBe("succeeded");
    expect((await statusOf(gift!.id)).status).toBe("succeeded");
  });

  // ── the raw body ───────────────────────────────────────────────────────────

  it("verifies the RAW bytes, so a re-serialised body would not have passed", async () => {
    // 🛑 THIS IS WHY THE ROUTE READS `request.text()` AND NOT `request.json()`.
    // The signature covers the bytes Stripe sent. Parsing and re-stringifying
    // produces equivalent JSON with different bytes, and every delivery would
    // then fail verification — a break that reads as "Stripe's secret is wrong"
    // and would be chased in the Dashboard for hours.
    //
    // Asserted by sending bytes that JSON.stringify would never produce: pretty
    // printing and a key order the SDK's own re-serialisation would not preserve.
    // The route accepts it, so the route did not touch the bytes.
    const id = await pendingTicket();
    const pretty = JSON.stringify(
      {
        type: "checkout.session.completed",
        id: "evt_pretty_1",
        data: { object: { payment_intent: "pi_pretty_1", metadata: { contributionId: id }, payment_status: "paid", mode: "payment", ...(await paidFor([id])) } },
      },
      null,
      2,
    );
    expect(pretty).toContain("\n  "); // it really is not a compact re-serialisation
    const res = await signed(pretty);
    expect(res.status).toBe(200);
    expect((await statusOf(id)).status).toBe("succeeded");
  });

  // ── the retry-safe failure ─────────────────────────────────────────────────

  it("answers 500 and invites the retry when the settlement itself throws", async () => {
    // A REAL throw, not a mocked one: `contributionId` is not a UUID, so the
    // conditional UPDATE inside applySettlement raises 22P02 from Postgres. That
    // is the same shape as the transient DB faults this branch exists for — the
    // route must not swallow it into a 200, because Stripe would then never
    // redeliver and the payment would have no row.
    const res = await signed(await sessionCompleted("not-a-uuid"));
    expect(res.status).toBe(500);
    // The body says out loud that a retry is wanted. It is read by a human in the
    // Stripe Dashboard's event log, which is the only place this text ever
    // appears, so it has to say what to do rather than name a Postgres code.
    expect(await res.text()).toMatch(/^Webhook processing error \(safe to retry\): /);
  });

  it("tells a MALFORMED body from a failed settlement — 400, not 500", async () => {
    // Signed, so it is genuinely from Stripe, but not an event we can plan. The
    // split is the point: this can never succeed on a retry, so it must be
    // terminal, while the case above must not be.
    const res = await signed("this is not json");
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/^Webhook error: /);
  });

  it("an event type Harbour does not handle is accepted and ignored", async () => {
    // Stripe sends whatever the endpoint is subscribed to, and a subscription
    // widened in the Dashboard must not turn into a wall of 400s that eventually
    // disables the endpoint — which is how a real settlement gets lost.
    const res = await signed(JSON.stringify({ id: "evt_unhandled", type: "customer.created", data: { object: { id: "cus_1" } } }));
    expect(res.status).toBe(200);
    expect((await res.json()).settlement).toBe("ignore");
  });
});
