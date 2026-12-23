import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * ONE STRIPE CUSTOMER PER MEMBER, AND A RENEWAL THAT HAS LANDED IS NOT AN ERROR.
 *
 * A membership Checkout used to name no customer, so every renewal made a new
 * Stripe Customer and re-pointed the member at it. The signed-in holder's
 * Checkout now bills the customer on file; the signed-out branches go by
 * email, because Stripe prefills a named customer's saved card and billing
 * address. A customer this key does not hold opens the page by email instead.
 *
 * And "Renew now" pressed in a tab left open after the renewal landed used to
 * say the payment could not be started; it now lands where the payment did.
 *
 * Driven through the REAL join route and the webhook with a REAL signature, as
 * membership-one-checkout.integration.test.ts is: the Stripe SDK is faked (its
 * `webhooks` namespace is the genuine one) and the sender is faked one layer
 * below the chokepoint, so every email really renders.
 */
type Sent = { to: string | string[]; subject: string; text: string };
const sent: Sent[] = [];

vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    sendEmail: async (msg: Sent) => {
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

vi.mock("../../src/services/jobs.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/jobs.js")>();
  return { ...actual, enqueuePaymentEmailRetry: async () => undefined };
});

const PRICE = 5000;
const YEAR = 365 * 86_400;

type CreateParams = { mode: string; metadata: Record<string, string>; customer?: string; customer_email?: string };
/** Every Checkout Session asked for, as its params, refused ones included. */
const asked: CreateParams[] = [];
/** The Sessions Stripe opened. */
const created: CreateParams[] = [];
/** Customers this key has never heard of (minted under the other mode, or deleted). */
const goneCustomers = new Set<string>();
/** Stripe refusing every Checkout Session (an outage). */
const outage = { on: false };
type FakeSession = { status: "open" | "complete" | "expired"; metadata: Record<string, string>; customer: string | null; created: number };
const sessions = new Map<string, FakeSession>();
type FakeSub = { status: "active" | "canceled"; customer: string; invoice: string; created: number; metadata: Record<string, string> };
const subs = new Map<string, FakeSub>();
const cancelled: string[] = [];
const refunds: { params: Record<string, unknown> }[] = [];

const now = () => Math.floor(Date.now() / 1000);
const subOf = (sessionId: string) => `sub_${sessionId}`;
const invoiceOf = (sessionId: string) => `in_${sessionId}`;
/** The customer a paid Session bills: the one it named, or the one Stripe makes. */
const customerOf = (sessionId: string) => sessions.get(sessionId)!.customer ?? `cus_new_${sessionId}`;

const sessionObject = (id: string, s: FakeSession) => ({
  id,
  object: "checkout.session",
  mode: "subscription",
  status: s.status,
  payment_status: s.status === "complete" ? "paid" : "unpaid",
  subscription: s.status === "complete" ? subOf(id) : null,
  customer: s.status === "complete" ? customerOf(id) : s.customer,
  metadata: s.metadata,
  client_reference_id: s.metadata.memberId,
  amount_total: PRICE,
  currency: "gbp",
  created: s.created,
});

const invoiceObject = (subId: string, sub: FakeSub) => ({
  id: sub.invoice,
  object: "invoice",
  status: "paid",
  billing_reason: "subscription_create",
  amount_paid: PRICE,
  currency: "gbp",
  customer: sub.customer,
  created: sub.created,
  status_transitions: { paid_at: sub.created },
  lines: { data: [{ period: { end: sub.created + YEAR } }] },
  parent: { subscription_details: { subscription: subId, metadata: sub.metadata } },
});

vi.mock("stripe", async (importActual) => {
  const actual = await importActual<typeof import("stripe")>();
  const refused = (message: string, code?: string, param?: string) =>
    new actual.default.errors.StripeInvalidRequestError({ message, type: "invalid_request_error", code, param } as never);
  class FakeStripe {
    static errors = actual.default.errors;
    /** The genuine HMAC verification. */
    webhooks = actual.default.webhooks;
    // Settlement asks what is already refunded on the charge: nothing here.
    paymentIntents = { retrieve: async () => ({ latest_charge: { amount_refunded: 0 } }) };
    checkout = {
      sessions: {
        create: async (params: CreateParams) => {
          asked.push(params);
          if (outage.on) throw new actual.default.errors.StripeAPIError({ message: "An error occurred with our connection to Stripe.", type: "api_error" } as never);
          if (params.customer && params.customer_email) throw refused("You may only specify one of these parameters: customer, customer_email.");
          if (params.customer && goneCustomers.has(params.customer)) throw refused(`No such customer: '${params.customer}'`, "resource_missing", "customer");
          created.push(params);
          const id = `cs_fake_${created.length}`;
          sessions.set(id, { status: "open", metadata: params.metadata, customer: params.customer ?? null, created: now() });
          return { id, url: `https://checkout.stripe.test/${created.length}` };
        },
        retrieve: async (id: string) => {
          const s = sessions.get(id);
          if (!s) throw refused("No such checkout.session", "resource_missing");
          return sessionObject(id, s);
        },
        expire: async (id: string) => {
          const s = sessions.get(id);
          if (s?.status !== "open") throw refused("Only open Checkout Sessions can be expired");
          s.status = "expired";
          return sessionObject(id, s);
        },
      },
    };
    subscriptions = {
      retrieve: async (id: string, opts?: { expand?: string[] }) => {
        const sub = subs.get(id);
        if (!sub) throw refused(`No such subscription: '${id}'`, "resource_missing");
        const inv = invoiceObject(id, sub);
        return {
          id,
          object: "subscription",
          status: sub.status,
          customer: sub.customer,
          created: sub.created,
          metadata: sub.metadata,
          default_payment_method: null,
          items: { data: [{ current_period_end: sub.created + YEAR }] },
          latest_invoice: opts?.expand?.includes("latest_invoice") ? inv : inv.id,
        };
      },
      cancel: async (id: string) => {
        const sub = subs.get(id);
        if (!sub || sub.status === "canceled") throw refused(`No such subscription: '${id}'`, "resource_missing");
        sub.status = "canceled";
        cancelled.push(id);
        return { id, status: "canceled" };
      },
    };
    invoicePayments = {
      list: async (params: { invoice: string }) => ({ data: [{ payment: { type: "payment_intent", payment_intent: `pi_${params.invoice}` } }] }),
    };
    refunds = {
      create: async (params: Record<string, unknown>) => {
        refunds.push({ params });
        return { id: `re_fake_${refunds.length}` };
      },
    };
  }
  return { default: FakeStripe };
});

const WEBHOOK_SECRET = "whsec_harbour_fake_secret";
const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("membership: one Stripe customer per member, and a landed renewal (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let joinRoute: typeof import("../../src/pages/api/membership/join.js");
  let webhook: typeof import("../../src/pages/api/stripe/webhook.js");
  let RealStripe: typeof import("stripe").default;
  let tierId: string;
  let n = 0;

  const DAY = 86_400_000;
  const REFUNDED = "We’ve refunded £50";

  type Actor = { id: string; role: "member" } | null;

  /** "Renew now" (signed in, from `from`), or Join on the form (signed out). */
  const press = (actor: Actor, opts: { from?: string; fields?: Record<string, string> } = {}) => {
    const form = new FormData();
    form.set("tierSlug", "uk-member");
    const from = opts.from ?? (actor ? "account" : undefined);
    if (from) form.set("from", from);
    for (const [k, v] of Object.entries(opts.fields ?? {})) form.set(k, v);
    return joinRoute.POST({
      request: new Request("http://localhost/api/membership/join", { method: "POST", body: form }),
      clientAddress: `198.51.100.${(n++ % 200) + 1}`,
      url: new URL("http://localhost/api/membership/join"),
      locals: { actor },
      cookies: { set: () => undefined },
      redirect: (to: string, status = 302) => new Response(null, { status, headers: { location: to } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any) as Promise<Response>;
  };

  /** A genuinely signed delivery of `payload`, exactly as Stripe sends it. */
  const deliver = async (payload: string) => {
    const res = (await webhook.POST({
      request: new Request("http://localhost/api/stripe/webhook", {
        method: "POST",
        body: payload,
        headers: { "content-type": "application/json", "stripe-signature": RealStripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET }) },
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any)) as Response;
    expect(res.status, `the webhook took ${payload.slice(0, 80)}`).toBe(200);
    return res;
  };

  const completed = (sessionId: string) =>
    JSON.stringify({ id: `evt_${n++}`, type: "checkout.session.completed", data: { object: sessionObject(sessionId, sessions.get(sessionId)!) } });
  const invoicePaid = (sessionId: string) =>
    JSON.stringify({ id: `evt_${n++}`, type: "invoice.payment_succeeded", data: { object: invoiceObject(subOf(sessionId), subs.get(subOf(sessionId))!) } });

  /** Paid on Stripe's page: the Session completes and its subscription starts, on the customer it billed. */
  const payOnStripe = (sessionId: string) => {
    const s = sessions.get(sessionId)!;
    s.status = "complete";
    subs.set(subOf(sessionId), { status: "active", customer: customerOf(sessionId), invoice: invoiceOf(sessionId), created: now(), metadata: s.metadata });
  };
  /** Paid, and both of Stripe's events delivered. */
  const payAndSettle = async (sessionId: string) => {
    payOnStripe(sessionId);
    await deliver(completed(sessionId));
    await deliver(invoicePaid(sessionId));
  };

  beforeAll(async () => {
    // Read into module-level consts at import (services/stripe.ts), so stubbed
    // BEFORE the first dynamic import.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", WEBHOOK_SECRET);
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    joinRoute = await import("../../src/pages/api/membership/join.js");
    webhook = await import("../../src/pages/api/stripe/webhook.js");
    RealStripe = (await vi.importActual<typeof import("stripe")>("stripe")).default;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    asked.length = 0;
    created.length = 0;
    goneCustomers.clear();
    outage.on = false;
    sessions.clear();
    subs.clear();
    cancelled.length = 0;
    refunds.length = 0;
    const [t] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: PRICE, billingInterval: "year", stripePriceId: "price_uk" })
      .returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
  });

  // ── fixtures ──────────────────────────────────────────────────────────────

  /** A member a month past their renewal date, with nothing collecting: "Renew now" is theirs. */
  async function overdueMember(stripeCustomerId: string | null = null): Promise<{ id: string; role: "member" }> {
    n += 1;
    const [m] = await db
      .insert(schema.members)
      .values({ email: `hans.cohn${n}@example.org`, firstName: "Hans", lastName: "Cohn", stripeCustomerId })
      .returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId,
      status: "active",
      renewalType: "manual",
      startedAt: new Date(Date.now() - 400 * DAY),
      currentPeriodEnd: new Date(Date.now() - 30 * DAY),
    });
    return { id: m!.id, role: "member" };
  }

  const rowsOf = (memberId: string) => db.select().from(schema.memberships).where(eq(schema.memberships.memberId, memberId));
  const customerOnFile = async (memberId: string) =>
    (await db.select({ c: schema.members.stripeCustomerId }).from(schema.members).where(eq(schema.members.id, memberId)))[0]?.c ?? null;
  const ledger = (memberId: string) =>
    db
      .select()
      .from(schema.contributions)
      .where(and(eq(schema.contributions.memberId, memberId), eq(schema.contributions.type, "subscription")));
  /** How the page named its payer: the customer, or the address. */
  const payerOf = (p: CreateParams) => ({ customer: p.customer ?? null, customerEmail: p.customer_email ?? null });

  // ── one customer per member ───────────────────────────────────────────────

  it("a renewal bills the customer on file, and the member keeps it", async () => {
    const me = await overdueMember("cus_on_file");

    expect((await press(me)).headers.get("location")).toBe("https://checkout.stripe.test/1");
    expect(payerOf(created[0]!), "the page names the customer, not the address").toEqual({ customer: "cus_on_file", customerEmail: null });

    await payAndSettle("cs_fake_1");
    const [row] = await rowsOf(me.id);
    expect([row!.status, row!.stripeSubscriptionId]).toEqual(["active", subOf("cs_fake_1")]);
    expect(subs.get(subOf("cs_fake_1"))!.customer, "the subscription is on that customer").toBe("cus_on_file");
    expect(await customerOnFile(me.id), "still the one customer").toBe("cus_on_file");
  });

  it("a signed-in member with no customer yet pays by address, and gets the one Stripe makes", async () => {
    const me = await overdueMember(null);
    await press(me);
    const [person] = await db.select({ email: schema.members.email }).from(schema.members).where(eq(schema.members.id, me.id));
    expect(payerOf(created[0]!)).toEqual({ customer: null, customerEmail: person!.email });

    await payAndSettle("cs_fake_1");
    expect(await customerOnFile(me.id)).toBe("cus_new_cs_fake_1");
  });

  it("a customer Stripe no longer holds opens the page by address, and the payment's customer replaces it", async () => {
    // Minted under the sandbox before the live keys went in, or deleted in the Dashboard.
    const me = await overdueMember("cus_sandbox_era");
    goneCustomers.add("cus_sandbox_era");
    const [person] = await db.select({ email: schema.members.email }).from(schema.members).where(eq(schema.members.id, me.id));

    expect((await press(me)).headers.get("location"), "the member still reaches Stripe").toBe("https://checkout.stripe.test/1");
    expect(asked.map(payerOf), "asked once by customer, then by address").toEqual([
      { customer: "cus_sandbox_era", customerEmail: null },
      { customer: null, customerEmail: person!.email },
    ]);

    await payAndSettle("cs_fake_1");
    expect((await rowsOf(me.id))[0]!.status).toBe("active");
    expect(await customerOnFile(me.id), "the stale id replaced").toBe("cus_new_cs_fake_1");
  });

  it("a signed-out rejoin never names the record's customer: the address alone must not show their card", async () => {
    const email = "lapsed.rejoiner@example.org";
    await db.insert(schema.members).values({ email, firstName: "Edmund", lastName: "Hartley", filingState: "archived", archivedAt: new Date(Date.now() - 90 * DAY), stripeCustomerId: "cus_from_before" });

    const res = await press(null, { fields: { firstName: "Edmund", lastName: "Hartley", email } });
    expect(res.headers.get("location")).toBe("https://checkout.stripe.test/1");
    expect(created[0]!.metadata.rejoinMemberId, "the rejoin branch").toBeTruthy();
    expect(payerOf(created[0]!)).toEqual({ customer: null, customerEmail: email });
  });

  it("both pages paid on the one customer: the second is still found, ended and refunded once", async () => {
    const me = await overdueMember("cus_on_file");
    await press(me);
    // The second tab pressed before the first page was remembered.
    await db.update(schema.members).set({ membershipCheckoutSessionId: null }).where(eq(schema.members.id, me.id));
    await press(me);
    expect(created.map((c) => c.customer), "both pages bill the one customer").toEqual(["cus_on_file", "cus_on_file"]);

    payOnStripe("cs_fake_1");
    payOnStripe("cs_fake_2");
    for (const id of ["cs_fake_1", "cs_fake_2", "cs_fake_1", "cs_fake_2"]) {
      await deliver(completed(id));
      await deliver(invoicePaid(id));
    }

    const rows = await rowsOf(me.id);
    expect(rows.map((r) => [r.status, r.stripeSubscriptionId])).toEqual([["active", subOf("cs_fake_1")]]);
    expect(cancelled).toEqual([subOf("cs_fake_2")]);
    expect((await ledger(me.id)).map((c) => [c.stripeInvoiceId, c.status]).sort()).toEqual([
      [invoiceOf("cs_fake_1"), "succeeded"],
      [invoiceOf("cs_fake_2"), "refunded"],
    ]);
    expect(refunds.map((r) => r.params.payment_intent)).toEqual([`pi_${invoiceOf("cs_fake_2")}`]);
    expect(sent.filter((s) => s.subject === REFUNDED)).toHaveLength(1);
    expect(await customerOnFile(me.id)).toBe("cus_on_file");
  });

  // ── a renewal that has already landed ─────────────────────────────────────

  it("Renew now in a tab left open after the renewal landed goes to the paid account, not an error", async () => {
    const me = await overdueMember("cus_on_file");
    await press(me);
    await payAndSettle("cs_fake_1");

    const res = await press(me);
    expect(res.status).toBe(303);
    expect(res.headers.get("location"), "where the payment sent them").toBe("/account?renewed=1");
    expect(created, "no second Stripe page").toHaveLength(1);
    expect(cancelled).toEqual([]);
    expect(refunds).toEqual([]);
    expect((await ledger(me.id)).map((c) => c.status)).toEqual(["succeeded"]);
  });

  it("the welcome and renew card steps land on their own paid state too", async () => {
    const me = await overdueMember();
    await press(me, { from: "renew-card" });
    await payAndSettle("cs_fake_1");

    expect((await press(me, { from: "renew-card" })).headers.get("location")).toBe("/renew/step/card?cards=renewed");
    expect((await press(me, { from: "welcome-card" })).headers.get("location")).toBe("/welcome/step/card?cards=renewed");
    expect(created).toHaveLength(1);
  });

  it("a renewal Stripe refuses from the renew card step is answered on that step, not the welcome one", async () => {
    const me = await overdueMember();
    outage.on = true;

    expect((await press(me, { from: "renew-card" })).headers.get("location")).toBe("/renew/step/card?cards=renewal-error");
    expect((await press(me, { from: "welcome-card" })).headers.get("location")).toBe("/welcome/step/card?cards=renewal-error");
    expect((await press(me, { from: "account" })).headers.get("location")).toBe("/account?billing=renewal-error");
    expect(created).toEqual([]);
  });
});
