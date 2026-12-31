import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * ONE MEMBERSHIP, ONE PAYMENT.
 *
 * "Renew now" (or Join) pressed in two tabs before either was paid used to
 * open two subscription Checkout Sessions; paying both made the second
 * activation supersede the first and cancel its subscription, its year's
 * money neither refunded nor recorded. A second press now closes the page the
 * first opened, or settles it if it was paid; a second payment that lands
 * anyway (both pages open at once) is ended and refunded on its own ledger
 * line, with one refund email, however the events arrive and however often.
 *
 * Driven through the REAL join route and the webhook with a REAL signature, as
 * journal-one-payment.integration.test.ts is: the Stripe SDK is faked (its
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

/** Every Checkout Session asked for, as its params. */
const created: { metadata: Record<string, string>; mode: string }[] = [];
/** Stripe's own record of each Session: open until paid or expired. */
type FakeSession = { status: "open" | "complete" | "expired"; metadata: Record<string, string>; created: number };
const sessions = new Map<string, FakeSession>();
/** The subscription a paid Session started, with its first invoice. */
type FakeSub = { status: "active" | "canceled"; customer: string; invoice: string; created: number; metadata: Record<string, string> };
const subs = new Map<string, FakeSub>();
const expired: string[] = [];
/** Sessions whose look-up Stripe refuses with something other than "no such object". */
const lookupRefusals = new Set<string>();
/** Sessions Stripe says are open and then refuses to expire (paid in the last second). */
const expireRefusals = new Set<string>();
/** Stripe unreachable for every look-up. */
let stripeDown = false;
const retrieved: string[] = [];
/** Runs in the middle of an expire: what another request does in that moment. */
let whileExpiring: (() => Promise<void>) | null = null;
const cancelled: string[] = [];
const refunds: { params: Record<string, unknown>; idempotencyKey?: string }[] = [];

const now = () => Math.floor(Date.now() / 1000);
const subOf = (sessionId: string) => `sub_${sessionId}`;
const invoiceOf = (sessionId: string) => `in_${sessionId}`;

const sessionObject = (id: string, s: FakeSession) => ({
  id,
  object: "checkout.session",
  mode: "subscription",
  status: s.status,
  payment_status: s.status === "complete" ? "paid" : "unpaid",
  subscription: s.status === "complete" ? subOf(id) : null,
  customer: s.status === "complete" ? `cus_${id}` : null,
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
  const noSuch = (what: string, code?: string) => new actual.default.errors.StripeInvalidRequestError({ message: what, type: "invalid_request_error", code } as never);
  class FakeStripe {
    static errors = actual.default.errors;
    /** The genuine HMAC verification. */
    webhooks = actual.default.webhooks;
    // Settlement asks what is already refunded on the charge: nothing here.
    paymentIntents = { retrieve: async () => ({ latest_charge: { amount_refunded: 0 } }) };
    checkout = {
      sessions: {
        create: async (params: { mode: string; metadata: Record<string, string> }) => {
          created.push(params);
          const id = `cs_fake_${created.length}`;
          sessions.set(id, { status: "open", metadata: params.metadata, created: now() });
          return { id, url: `https://checkout.stripe.test/${created.length}` };
        },
        retrieve: async (id: string) => {
          retrieved.push(id);
          if (stripeDown) throw new Error("network down");
          if (lookupRefusals.has(id)) throw noSuch("Invalid request");
          const s = sessions.get(id);
          if (!s) throw noSuch("No such checkout.session", "resource_missing");
          return sessionObject(id, s);
        },
        expire: async (id: string) => {
          if (expireRefusals.has(id)) throw noSuch("Only open Checkout Sessions can be expired");
          const s = sessions.get(id);
          if (s?.status !== "open") throw noSuch("Only open Checkout Sessions can be expired");
          s.status = "expired";
          expired.push(id);
          await whileExpiring?.();
          return sessionObject(id, s);
        },
      },
    };
    subscriptions = {
      retrieve: async (id: string, opts?: { expand?: string[] }) => {
        const sub = subs.get(id);
        if (!sub) throw noSuch(`No such subscription: '${id}'`, "resource_missing");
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
        if (!sub || sub.status === "canceled") throw noSuch(`No such subscription: '${id}'`, "resource_missing");
        sub.status = "canceled";
        cancelled.push(id);
        return { id, status: "canceled" };
      },
    };
    invoicePayments = {
      list: async (params: { invoice: string }) => ({ data: [{ payment: { type: "payment_intent", payment_intent: `pi_${params.invoice}` } }] }),
    };
    refunds = {
      create: async (params: Record<string, unknown>, opts?: { idempotencyKey?: string }) => {
        refunds.push({ params, idempotencyKey: opts?.idempotencyKey });
        return { id: `re_fake_${refunds.length}` };
      },
    };
  }
  return { default: FakeStripe };
});

const WEBHOOK_SECRET = "whsec_harbour_fake_secret";
const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("membership: one membership, one payment (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let joinRoute: typeof import("../../src/pages/api/membership/join.js");
  let webhook: typeof import("../../src/pages/api/stripe/webhook.js");
  let RealStripe: typeof import("stripe").default;
  let tierId: string;
  let n = 0;

  const REFUNDED = "We’ve refunded £50";
  const DAY = 86_400_000;

  type Actor = { id: string; role: "member" } | null;

  /** "Renew now" on the account card (signed in), or Join on the form (signed out). */
  const press = (actor: Actor, fields: Record<string, string> = {}) => {
    const form = new FormData();
    form.set("tierSlug", "uk-member");
    if (actor) form.set("from", "account");
    for (const [k, v] of Object.entries(fields)) form.set(k, v);
    return joinRoute.POST({
      request: new Request("http://localhost/api/membership/join", { method: "POST", body: form }),
      clientAddress: `203.0.113.${(n++ % 200) + 1}`,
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

  /** Paid on Stripe's page: the Session completes and its subscription starts, with its first invoice paid. Nothing delivered yet. */
  const payOnStripe = (sessionId: string) => {
    const s = sessions.get(sessionId)!;
    s.status = "complete";
    subs.set(subOf(sessionId), { status: "active", customer: `cus_${sessionId}`, invoice: invoiceOf(sessionId), created: now(), metadata: s.metadata });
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
    created.length = 0;
    sessions.clear();
    subs.clear();
    expired.length = 0;
    lookupRefusals.clear();
    expireRefusals.clear();
    whileExpiring = null;
    stripeDown = false;
    retrieved.length = 0;
    cancelled.length = 0;
    refunds.length = 0;
    const [t] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: PRICE, billingInterval: "year", stripePriceId: "price_uk" })
      .returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
  });

  // ── fixtures ──────────────────────────────────────────────────────────────

  /** A migrated member a month past their renewal date, with nothing collecting: "Renew now" is theirs. */
  async function overdueMember(): Promise<{ id: string; role: "member" }> {
    n += 1;
    const [m] = await db.insert(schema.members).values({ email: `rollo.may${n}@example.org`, firstName: "Rollo", lastName: "May" }).returning({ id: schema.members.id });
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
  const pointerOf = async (memberId: string) =>
    (await db.select({ p: schema.members.membershipCheckoutSessionId }).from(schema.members).where(eq(schema.members.id, memberId)))[0]?.p ?? null;
  const ledger = (memberId: string) =>
    db
      .select()
      .from(schema.contributions)
      .where(and(eq(schema.contributions.memberId, memberId), eq(schema.contributions.type, "subscription")));
  const subjects = () => sent.map((s) => s.subject).sort();

  /** Two pages open at once: the second press made while the first page was not yet remembered (a page opened before this release, or two presses at the same moment). */
  async function twoOpenPages(actor: { id: string; role: "member" }) {
    await press(actor);
    await db.update(schema.members).set({ membershipCheckoutSessionId: null }).where(eq(schema.members.id, actor.id));
    await press(actor);
    expect(created, "two Stripe pages").toHaveLength(2);
    expect(expired, "neither closed").toEqual([]);
  }

  // ── a second press: one open page ─────────────────────────────────────────

  it("a second Renew now closes the first Stripe page and opens one in its place", async () => {
    const me = await overdueMember();

    expect((await press(me)).headers.get("location")).toBe("https://checkout.stripe.test/1");
    expect(await pointerOf(me.id), "the page remembered").toBe("cs_fake_1");
    expect((await press(me)).headers.get("location")).toBe("https://checkout.stripe.test/2");

    expect(expired, "the first page closed").toEqual(["cs_fake_1"]);
    expect(await pointerOf(me.id)).toBe("cs_fake_2");
    expect(created.map((c) => [c.mode, c.metadata.memberId]), "both for the same member").toEqual([
      ["subscription", me.id],
      ["subscription", me.id],
    ]);
    expect(await rowsOf(me.id), "no row added").toHaveLength(1);
  });

  it("a signed-out joiner's second press on the form closes the first page too", async () => {
    const fields = { firstName: "Elske", lastName: "van Dijken", email: "elske.vd@example.org" };
    expect((await press(null, fields)).headers.get("location")).toBe("https://checkout.stripe.test/1");
    expect((await press(null, fields)).headers.get("location")).toBe("https://checkout.stripe.test/2");

    expect(expired).toEqual(["cs_fake_1"]);
    const [joiner] = await db.select().from(schema.members).where(eq(schema.members.email, "elske.vd@example.org"));
    expect(joiner!.membershipCheckoutSessionId).toBe("cs_fake_2");
    expect(created.map((c) => c.metadata.memberId)).toEqual([joiner!.id, joiner!.id]);
  });

  it("a press after the first page was paid settles it and opens no second page", async () => {
    const me = await overdueMember();
    await press(me);
    // Paid in the other tab; Stripe's webhook has not arrived yet.
    payOnStripe("cs_fake_1");

    const res = await press(me);
    expect(res.headers.get("location"), "where the payment sends them").toBe("http://localhost/account?renewed=1");
    expect(created, "no second Stripe page").toHaveLength(1);
    const [row] = await rowsOf(me.id);
    expect([row!.status, row!.stripeSubscriptionId], "renewed from Stripe's own record").toEqual(["active", subOf("cs_fake_1")]);
    expect(await pointerOf(me.id), "nothing left open").toBeNull();

    // The webhooks arriving later, and a press from a tab left open, change nothing.
    await deliver(completed("cs_fake_1"));
    await deliver(invoicePaid("cs_fake_1"));
    expect((await press(me)).headers.get("location"), "a member now: nothing to buy, and the renewal is paid").toBe("/account?renewed=1");
    expect(created).toHaveLength(1);
    expect(cancelled).toEqual([]);
    expect(refunds).toEqual([]);
    expect((await ledger(me.id)).map((c) => [c.status, c.amountPennies])).toEqual([["succeeded", PRICE]]);
  });

  it("a remembered page this Stripe account has never heard of holds nothing open", async () => {
    const me = await overdueMember();
    // An id from the other Stripe mode: Stripe answers "no such object".
    await db.update(schema.members).set({ membershipCheckoutSessionId: "cs_other_mode" }).where(eq(schema.members.id, me.id));

    expect((await press(me)).headers.get("location")).toBe("https://checkout.stripe.test/1");
    expect(expired).toEqual([]);
    expect(await pointerOf(me.id)).toBe("cs_fake_1");
  });

  it("any other refusal to look the page up opens no second page", async () => {
    const me = await overdueMember();
    await press(me);
    lookupRefusals.add("cs_fake_1");

    expect((await press(me)).headers.get("location"), "they are told to try again").toBe("/account?billing=renewal-error");
    expect(created, "no second Stripe page").toHaveLength(1);
    expect(await pointerOf(me.id), "the first page still remembered").toBe("cs_fake_1");
  });

  // ── both pages paid ───────────────────────────────────────────────────────

  it("both pages paid: the first is the membership, the second is ended and refunded on its own line, once", async () => {
    const me = await overdueMember();
    await twoOpenPages(me);

    payOnStripe("cs_fake_1");
    payOnStripe("cs_fake_2");
    await deliver(completed("cs_fake_1"));
    await deliver(invoicePaid("cs_fake_1"));
    await deliver(completed("cs_fake_2"));
    await deliver(invoicePaid("cs_fake_2"));
    // Redeliveries of everything change nothing more.
    for (const id of ["cs_fake_1", "cs_fake_2"]) {
      await deliver(completed(id));
      await deliver(invoicePaid(id));
    }

    const [row] = await rowsOf(me.id);
    expect([row!.status, row!.stripeSubscriptionId], "the first payment is the membership").toEqual(["active", subOf("cs_fake_1")]);
    expect(cancelled, "only the second subscription ended").toEqual([subOf("cs_fake_2")]);
    expect(subs.get(subOf("cs_fake_1"))!.status).toBe("active");

    const lines = await ledger(me.id);
    const kept = lines.find((c) => c.stripeInvoiceId === invoiceOf("cs_fake_1"))!;
    const second = lines.find((c) => c.stripeInvoiceId === invoiceOf("cs_fake_2"))!;
    expect(lines, "one line per payment").toHaveLength(2);
    expect([kept.status, kept.refundAmountPennies]).toEqual(["succeeded", null]);
    expect([second.status, second.amountPennies, second.refundAmountPennies, second.stripePaymentIntentId, (second.metadata as Record<string, unknown>).secondPaymentOf], "the second is on the ledger, refunded").toEqual([
      "refunded",
      PRICE,
      PRICE,
      `pi_${invoiceOf("cs_fake_2")}`,
      subOf("cs_fake_1"),
    ]);
    expect(refunds.map((r) => r.params), "one refund, of the second payment").toEqual([{ payment_intent: `pi_${invoiceOf("cs_fake_2")}`, amount: PRICE, reason: "requested_by_customer", metadata: expect.any(Object) }]);
    expect(sent.filter((s) => s.subject === REFUNDED), "the refund told once").toHaveLength(1);
    expect(sent.find((s) => s.subject === REFUNDED)!.text).toContain("For: Membership");
    expect(new Set(subjects()).size, "no email sent twice").toBe(sent.length);
    const [person] = await db.select().from(schema.members).where(eq(schema.members.id, me.id));
    expect(person!.stripeCustomerId, "billed through the kept subscription's customer").toBe("cus_cs_fake_1");
  });

  it.each(["invoice", "session"])("uses the paid retry name only after payment (%s first)", async (first) => {
    const fields = { firstName: "Earlier", lastName: "Applicant", email: "retry@example.org" };
    await press(null, fields);
    await press(null, { ...fields, firstName: "Actual", lastName: "Joiner" });
    const record = async () => (await db.select().from(schema.members).where(eq(schema.members.email, fields.email)))[0]!;
    const original = await record();
    expect(original.firstName).toBe("Earlier");
    // The original cart ages out between retry and payment.
    await db.update(schema.memberships).set({ createdAt: new Date(Date.now() - 8 * 86400000) })
      .where(eq(schema.memberships.memberId, original.id));
    const { expireStalePendingJoins } = await import("../../src/services/membership.js");
    await expireStalePendingJoins();
    expect(await rowsOf(original.id)).toHaveLength(1);
    expect(JSON.stringify(created[1]!.metadata)).not.toContain("Actual");
    payOnStripe("cs_fake_2");
    await deliver(first === "invoice" ? invoicePaid("cs_fake_2") : completed("cs_fake_2"));
    expect(await record()).toMatchObject({ firstName: "Actual", lastName: "Joiner", fullName: "Actual Joiner" });
    expect(await db.select().from(schema.pendingJoinNames)).toEqual([]);
    await db.update(schema.members).set({ fullName: "Updated independently" }).where(eq(schema.members.email, fields.email));
    await deliver(first === "invoice" ? completed("cs_fake_2") : invoicePaid("cs_fake_2"));
    expect((await record()).fullName).toBe("Updated independently");
  });

  it("a new joiner's second page settling late, its invoice first, is still the one given back", async () => {
    // Signed out, two tabs. The first press makes the account; the second
    // resumes the unfinished join.
    const fields = { firstName: "Irvin", lastName: "Yalom", email: "irvin.yalom@example.org" };
    await press(null, fields);
    const [joiner] = await db.select({ id: schema.members.id }).from(schema.members).where(eq(schema.members.email, fields.email));
    await twoOpenPagesAfterFirst(joiner!.id, { ...fields, firstName: "Losing" });

    payOnStripe("cs_fake_1");
    payOnStripe("cs_fake_2");
    // The order Stripe does not promise: the second subscription's invoice
    // overtakes its Session, which arrives last of all.
    await deliver(completed("cs_fake_1"));
    await deliver(invoicePaid("cs_fake_2"));
    await deliver(invoicePaid("cs_fake_1"));
    await deliver(completed("cs_fake_2"));

    expect((await db.select().from(schema.members).where(eq(schema.members.id, joiner!.id)))[0]!.firstName).toBe(fields.firstName);
    const rows = await rowsOf(joiner!.id);
    expect(rows.map((r) => [r.status, r.stripeSubscriptionId])).toEqual([["active", subOf("cs_fake_1")]]);
    expect(cancelled).toEqual([subOf("cs_fake_2")]);
    const lines = await ledger(joiner!.id);
    expect(lines.map((c) => [c.stripeInvoiceId, c.status]).sort()).toEqual([
      [invoiceOf("cs_fake_1"), "succeeded"],
      [invoiceOf("cs_fake_2"), "refunded"],
    ]);
    expect(refunds.map((r) => r.params.payment_intent)).toEqual([`pi_${invoiceOf("cs_fake_2")}`]);
    expect(sent.filter((s) => s.subject === REFUNDED)).toHaveLength(1);
    expect(new Set(subjects()).size, "one welcome, one refund email, nothing twice").toBe(sent.length);
  });

  it("both pages' events arriving at the same moment keep exactly one, every time", async () => {
    for (let round = 1; round <= 3; round++) {
      const me = await overdueMember();
      const from = created.length;
      await press(me);
      await db.update(schema.members).set({ membershipCheckoutSessionId: null }).where(eq(schema.members.id, me.id));
      await press(me);
      const [a, b] = [`cs_fake_${from + 1}`, `cs_fake_${from + 2}`];
      payOnStripe(a);
      payOnStripe(b);
      const before = { sent: sent.length, refunds: refunds.length };

      // A delivery that lost a race may fail and is redelivered, as Stripe does.
      const settle = (payload: string) => deliver(payload).catch(() => deliver(payload));
      await Promise.all([settle(completed(a)), settle(completed(b)), settle(invoicePaid(a)), settle(invoicePaid(b))]);

      const rows = await rowsOf(me.id);
      expect(rows.filter((r) => r.status === "active"), `round ${round}: one membership`).toHaveLength(1);
      const keptSub = rows[0]!.stripeSubscriptionId;
      expect([subOf(a), subOf(b)], `round ${round}`).toContain(keptSub);
      expect(subs.get(keptSub!)!.status, `round ${round}: the kept one still collects`).toBe("active");
      const lines = await ledger(me.id);
      expect(lines.map((c) => c.status).sort(), `round ${round}: one kept, one given back`).toEqual(["refunded", "succeeded"]);
      expect(refunds.slice(before.refunds).map((r) => r.params.amount), `round ${round}`).toEqual([PRICE]);
      expect(
        sent.slice(before.sent).filter((s) => s.subject === REFUNDED),
        `round ${round}: one refund email`,
      ).toHaveLength(1);
    }
  });

  /** The second tab's press, made before the first page was remembered. */
  async function twoOpenPagesAfterFirst(memberId: string, fields: Record<string, string>) {
    await db.update(schema.members).set({ membershipCheckoutSessionId: null }).where(eq(schema.members.id, memberId));
    await press(null, fields);
    expect(created).toHaveLength(2);
    expect(expired).toEqual([]);
  }

  // ── staff change a tier while a page is open ──────────────────────────────

  describe("a staff tier change and the member's open page", () => {
    const staff = { id: "00000000-0000-0000-0000-0000000000c1", role: "superadmin" as const };
    let studentId: string;

    /** A member on `slug`, a month from renewal, with the Session `cs` open and remembered (none: `cs` null). */
    async function memberWithPage(slug: "uk-member" | "student", cs: string | null, status: FakeSession["status"] = "open") {
      let [st] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, "student"));
      if (!st) {
        [st] = await db
          .insert(schema.membershipTiers)
          .values({ slug: "student", name: "Student member", pricePennies: 3500, billingInterval: "year", stripePriceId: "price_student", asksStillTraining: true })
          .returning();
      }
      studentId = st!.id;
      n += 1;
      const [m] = await db.insert(schema.members).values({ email: `staff.move${n}@example.org`, firstName: "Sam", lastName: "Moved", membershipCheckoutSessionId: cs }).returning();
      await db.insert(schema.memberships).values({
        memberId: m!.id,
        tierId: slug === "student" ? studentId : tierId,
        status: "active",
        renewalType: "manual",
        startedAt: new Date(Date.now() - 300 * DAY),
        currentPeriodEnd: new Date(Date.now() + 30 * DAY),
      });
      if (cs) sessions.set(cs, { status, metadata: { memberId: m!.id, tierId }, created: now() });
      return m!.id;
    }
    const tierOf = async (memberId: string) => {
      const [r] = await db
        .select({ slug: schema.membershipTiers.slug, sub: schema.memberships.stripeSubscriptionId, pending: schema.memberships.pendingTierId })
        .from(schema.memberships)
        .innerJoin(schema.membershipTiers, eq(schema.membershipTiers.id, schema.memberships.tierId))
        .where(eq(schema.memberships.memberId, memberId));
      return r!;
    };
    const change = async () => (await import("../../src/services/membership.js")).changeMembershipTier;
    const cancelMove = async () => (await import("../../src/services/pending-tier-move.js")).cancelPendingTierMove;

    it("closes the open page before a move now, and forgets it", async () => {
      const id = await memberWithPage("uk-member", "cs_open");
      await (await change())(staff, id, { toSlug: "student" });
      expect(expired).toEqual(["cs_open"]);
      expect(await pointerOf(id)).toBeNull();
      expect((await tierOf(id)).slug).toBe("student");
    });

    it("closes the open page before scheduling a move off a student tier", async () => {
      const id = await memberWithPage("student", "cs_open");
      await (await change())(staff, id, { toSlug: "uk-member" });
      expect(expired).toEqual(["cs_open"]);
      const r = await tierOf(id);
      expect([r.slug, r.pending !== null]).toEqual(["student", true]);
    });

    it("closes the page opened for the waiting tier when the move is cancelled, by the cancel and by naming the current tier", async () => {
      const id = await memberWithPage("student", "cs_wait");
      await (await change())(staff, id, { toSlug: "uk-member" });
      sessions.set("cs_wait2", { status: "open", metadata: { memberId: id, tierId }, created: now() });
      await db.update(schema.members).set({ membershipCheckoutSessionId: "cs_wait2" }).where(eq(schema.members.id, id));
      await (await cancelMove())(staff, id);
      expect(expired).toEqual(["cs_wait", "cs_wait2"]);
      expect((await tierOf(id)).pending).toBeNull();

      await (await change())(staff, id, { toSlug: "uk-member" });
      sessions.set("cs_wait3", { status: "open", metadata: { memberId: id, tierId }, created: now() });
      await db.update(schema.members).set({ membershipCheckoutSessionId: "cs_wait3" }).where(eq(schema.members.id, id));
      await (await change())(staff, id, { toSlug: "student" });
      expect(expired.at(-1)).toBe("cs_wait3");
      expect((await tierOf(id)).pending).toBeNull();
    });

    it("a page paid meanwhile is settled, and the change is refused", async () => {
      const id = await memberWithPage("student", null);
      await db.update(schema.memberships).set({ currentPeriodEnd: new Date(Date.now() - 30 * DAY) }).where(eq(schema.memberships.memberId, id));
      expect((await tierOf(id)).slug, "starts on the student tier").toBe("student");
      await press({ id, role: "member" });
      expect(created).toHaveLength(1);
      const cs = "cs_fake_1";
      // What they bought is the UK tier, so settlement has to change the row.
      sessions.get(cs)!.metadata.tierId = tierId;
      sessions.get(cs)!.metadata.owedPennies = String(PRICE);
      expect(await pointerOf(id)).toBe(cs);
      payOnStripe(cs);

      await expect((await change())(staff, id, { toSlug: "uk-member" })).rejects.toThrow(/just paid/);
      expect(expired).toEqual([]);
      expect(await pointerOf(id), "settled: pointer cleared").toBeNull();
      const r = await tierOf(id);
      expect([r.sub, r.slug], "settled as its webhook would: the subscription, the Session's tier").toEqual([subOf(cs), "uk-member"]);
      // The next try reads the settled record and goes through.
      await (await change())(staff, id, { toSlug: "student" });
      expect((await tierOf(id)).slug).toBe("student");
    });

    it("a page paid meanwhile is settled and a cancel of the waiting move is refused too", async () => {
      const id = await memberWithPage("student", null);
      await (await change())(staff, id, { toSlug: "uk-member" });
      expect((await tierOf(id)).pending).not.toBeNull();
      sessions.set("cs_paid", { status: "open", metadata: { memberId: id, tierId }, created: now() });
      await db.update(schema.members).set({ membershipCheckoutSessionId: "cs_paid" }).where(eq(schema.members.id, id));
      payOnStripe("cs_paid");

      await expect((await cancelMove())(staff, id)).rejects.toThrow(/just paid/);
      expect(expired).toEqual([]);
      expect(await pointerOf(id), "settled: pointer cleared").toBeNull();
      expect((await tierOf(id)).sub, "settled from Stripe's record").toBe(subOf("cs_paid"));
    });

    it("a newer page remembered while the old one was being closed survives the clear", async () => {
      const id = await memberWithPage("uk-member", "cs_old");
      whileExpiring = async () => {
        await db.update(schema.members).set({ membershipCheckoutSessionId: "cs_newer" }).where(eq(schema.members.id, id));
      };
      await (await change())(staff, id, { toSlug: "student" });
      expect(expired).toEqual(["cs_old"]);
      expect(await pointerOf(id)).toBe("cs_newer");
    });

    it("a page Stripe will not expire (paid in the last second) refuses and changes nothing", async () => {
      const id = await memberWithPage("uk-member", "cs_late");
      expireRefusals.add("cs_late");
      await expect((await change())(staff, id, { toSlug: "student" })).rejects.toThrow(/Stripe could not be reached/);
      expect((await tierOf(id)).slug).toBe("uk-member");
      expect(await pointerOf(id), "still remembered").toBe("cs_late");
    });

    it("Stripe unreachable refuses a member with a page remembered, for a move and a cancel", async () => {
      const id = await memberWithPage("student", "cs_open");
      stripeDown = true;
      await expect((await change())(staff, id, { toSlug: "uk-member" })).rejects.toThrow(/Stripe could not be reached/);
      stripeDown = false;
      await (await change())(staff, id, { toSlug: "uk-member" });
      await db.update(schema.members).set({ membershipCheckoutSessionId: "cs_open" }).where(eq(schema.members.id, id));
      sessions.set("cs_open", { status: "open", metadata: { memberId: id, tierId }, created: now() });
      stripeDown = true;
      await expect((await cancelMove())(staff, id)).rejects.toThrow(/Stripe could not be reached/);
      expect((await tierOf(id)).pending, "the move still waits").not.toBeNull();
    });

    it("an expired page, or one Stripe has never heard of, holds nothing: the change goes ahead and the pointer is forgotten", async () => {
      const gone = await memberWithPage("uk-member", "cs_old", "expired");
      await (await change())(staff, gone, { toSlug: "student" });
      expect(expired, "nothing to expire").toEqual([]);
      expect(await pointerOf(gone)).toBeNull();

      const unknown = await memberWithPage("uk-member", "cs_never");
      sessions.delete("cs_never");
      await (await change())(staff, unknown, { toSlug: "student" });
      expect(await pointerOf(unknown)).toBeNull();
    });

    it("a member with no page remembered is changed with Stripe down, and Stripe is not asked", async () => {
      const id = await memberWithPage("uk-member", null);
      stripeDown = true;
      await (await change())(staff, id, { toSlug: "student" });
      expect(retrieved).toEqual([]);
      expect((await tierOf(id)).slug).toBe("student");
    });

    it("a closed page's pointer no longer blocks a later change during an outage", async () => {
      const id = await memberWithPage("uk-member", "cs_open");
      await (await change())(staff, id, { toSlug: "student" });
      stripeDown = true;
      await (await change())(staff, id, { toSlug: "uk-member" });
      expect((await tierOf(id)).pending, "scheduled off the student tier").not.toBeNull();
    });
  });
});
