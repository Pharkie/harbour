import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * 🛑 HOW A MIGRATED MEMBER GETS A CARD ON FILE.
 *
 * Only a completed subscription Checkout writes `members.stripe_customer_id`,
 * so a member imported from WordPress has none, and the Billing Portal cannot
 * be opened without one.
 *
 * Hosted Checkout in `mode: "setup"` creates the customer and saves the card,
 * charging nothing; Harbour then creates the subscription billed from the
 * renewal date they ALREADY HAVE. So the year they paid for at WordPress runs
 * to its end and the card takes over on the day it would have run out.
 *
 * 🛑 TWO PARAMETERS CARRY THAT WHOLE RULE, and they are what this file is
 * really about: `billing_cycle_anchor` at the existing `current_period_end`, and
 * `proration_behavior: "none"`. Without the anchor Stripe bills a year today.
 * Without `"none"` it raises a pro-rata invoice today for the gap. Either one is
 * a charge the member was told would not happen, so both are asserted as values
 * rather than as "a subscription was created".
 *
 * Everything is faked (`vi.mock("stripe")`). No test here reaches the real
 * Stripe, and none needs to: what is being tested is the arguments Harbour
 * sends and the rows it writes afterwards.
 */
class FakeStripeError extends Error {
  code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

type Call = { params: Record<string, unknown> };
const customersCreated: Call[] = [];
const customersUpdated: { id: string; params: Record<string, unknown> }[] = [];
const sessionsCreated: Call[] = [];
const subsCreated: { params: Record<string, unknown>; opts?: { idempotencyKey?: string } }[] = [];
const portalSessions: { customer?: string; return_url?: string }[] = [];
/** The setup sessions Stripe is holding, by id — what `retrieve` answers with. */
const setupSessions = new Map<string, Record<string, unknown>>();
/** The card on each SetupIntent; absent means the intent saved nothing. */
const savedIntents = new Map<string, { paymentMethod: string | null; card?: { brand: string; last4: string; exp_month?: number; exp_year?: number } }>();
/** What Stripe is holding for the RENEWAL path, and the card on each. */
const subs = new Map<string, { card?: { brand: string; last4: string } }>();
/** Set to make the next `subscriptions.create` refuse. */
let subscriptionRefusal: Error | null = null;
/** Set to make the next `checkout.sessions.create` refuse. */
let sessionRefusal: Error | null = null;
let nextCustomer = 0;

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: FakeStripeError };
    customers = {
      create: async (params: Record<string, unknown>) => {
        customersCreated.push({ params });
        return { id: `cus_made_${++nextCustomer}` };
      },
      update: async (id: string, params: Record<string, unknown>) => {
        customersUpdated.push({ id, params });
        return { id };
      },
    };
    checkout = {
      sessions: {
        create: async (params: Record<string, unknown>) => {
          if (sessionRefusal) throw sessionRefusal;
          sessionsCreated.push({ params });
          const id = `cs_setup_${sessionsCreated.length}`;
          // What Stripe would hand back at the success redirect. `setup_intent`
          // and `customer` come back as ID STRINGS on a bare retrieve, which is
          // the shape `idOf` exists for.
          setupSessions.set(id, {
            id,
            mode: params.mode,
            status: "complete",
            // 🛑 THE FIELD THAT MADE THIS BRANCH INVISIBLE. Stripe sends every
            // setup session with `no_payment_required`, and `planSettlement`
            // opened by ignoring exactly that — so the fake states it rather
            // than leaving it out, or the ordering guard would test nothing.
            payment_status: "no_payment_required",
            customer: params.customer,
            client_reference_id: params.client_reference_id,
            metadata: params.metadata,
            setup_intent: `seti_${sessionsCreated.length}`,
          });
          savedIntents.set(`seti_${sessionsCreated.length}`, { paymentMethod: "pm_saved", card: { brand: "visa", last4: "4242", exp_month: 10, exp_year: 2027 } });
          return { id, url: `https://checkout.stripe.test/${id}` };
        },
        retrieve: async (id: string) => {
          const s = setupSessions.get(id);
          if (!s) throw new FakeStripeError(`No such checkout session: ${id}`, "resource_missing");
          return s;
        },
      },
    };
    setupIntents = {
      retrieve: async (id: string, opts?: { expand?: string[] }) => {
        const si = savedIntents.get(id);
        if (!si) throw new FakeStripeError(`No such setup intent: ${id}`, "resource_missing");
        // Honours the expand, so the assertion below is about the request the
        // service makes and not about a fake that always answers with an object.
        return {
          id,
          payment_method: si.card && opts?.expand?.includes("payment_method") ? { id: si.paymentMethod, card: si.card } : si.paymentMethod,
        };
      },
    };
    subscriptions = {
      create: async (params: Record<string, unknown>, opts?: { idempotencyKey?: string }) => {
        if (subscriptionRefusal) throw subscriptionRefusal;
        subsCreated.push({ params, opts });
        return { id: `sub_made_${subsCreated.length}` };
      },
      retrieve: async (id: string, opts?: { expand?: string[] }) => {
        const s = subs.get(id);
        // Honours the expand, so `captureSubscriptionCard` is tested on the
        // request it makes rather than on a fake that always answers.
        return {
          id,
          status: "active",
          items: { data: [{ id: "si_1", price: { id: "price_uk" } }] },
          default_payment_method: s?.card && opts?.expand?.includes("default_payment_method") ? { id: "pm_1", card: s.card } : null,
        };
      },
      update: async (id: string) => ({ id }),
    };
    billingPortal = {
      sessions: {
        create: async (params: { customer?: string; return_url?: string }) => {
          portalSessions.push(params);
          return { id: "bps_fake", url: `https://billing.stripe.test/${params.customer}` };
        },
      },
    };
  }
  return { default: FakeStripe };
});

/** Which system emails the settlement asked for. The `member_communications`
 *  ledger cannot answer this in a test: the row is written only when the send
 *  reports `ok`, and email is dormant here, so a wrong email would leave the
 *  same trace as a right one — no trace. */
const systemEmails: string[] = [];
vi.mock("../../src/services/system-emails.js", () => ({
  resolveSystemEmail: async () => ({ subject: "Subject" }),
  sendSystemEmail: async (key: string) => {
    systemEmails.push(key);
    return { result: { ok: false, reason: "not_configured" }, subject: "", text: "" };
  },
}));

const hasDb = await testDbAvailable();
const URLS = {
  successUrl: "https://harbour.test/welcome/step/card?cards=saved&session_id={CHECKOUT_SESSION_ID}",
  cancelUrl: "https://harbour.test/welcome/step/card",
  portalReturnUrl: "https://harbour.test/welcome/step/email",
};
const YEAR = 365 * 86_400_000;

describe.skipIf(!hasDb)("card capture for a member Stripe has never heard of (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let membership: typeof import("../../src/services/membership.js");
  let account: typeof import("../../src/services/account.js");
  let tierId: string;
  let n = 0;

  beforeAll(async () => {
    // Before the first import: `services/stripe.ts` reads STRIPE_SECRET_KEY at
    // module scope, so the key has to be in the environment already.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    stripe = await import("../../src/services/stripe.js");
    membership = await import("../../src/services/membership.js");
    account = await import("../../src/services/account.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    customersCreated.length = 0;
    customersUpdated.length = 0;
    sessionsCreated.length = 0;
    subsCreated.length = 0;
    portalSessions.length = 0;
    setupSessions.clear();
    savedIntents.clear();
    subs.clear();
    systemEmails.length = 0;
    subscriptionRefusal = null;
    sessionRefusal = null;
    nextCustomer = 0;
    const [t] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk" })
      .returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
  });

  /**
   * The migrated member: `manual`, no subscription, no card, no Stripe customer,
   * nine months into the year WordPress billed them for. This is what ~700
   * records look like on cut-over day.
   */
  async function migratedMember(opts: { periodEnd?: Date | null; customerId?: string } = {}) {
    const [m] = await db
      .insert(schema.members)
      .values({
        email: `migrated-${n++}@example.org`,
        firstName: "Ada",
        lastName: "Lovelace",
        ...(opts.customerId ? { stripeCustomerId: opts.customerId } : {}),
      })
      .returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId,
      status: "active",
      renewalType: "manual",
      startedAt: new Date(Date.now() - 275 * 86_400_000),
      currentPeriodEnd: opts.periodEnd === undefined ? new Date(Date.now() + 90 * 86_400_000) : opts.periodEnd,
    });
    return { id: m!.id, actor: { id: m!.id, role: "member" as const } };
  }

  const membershipRow = async (memberId: string) =>
    (await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, memberId)).orderBy(desc(schema.memberships.createdAt)).limit(1))[0]!;

  // ── the ask: which flow is this member's ───────────────────────────────────

  describe("ownCardCaptureUrl", () => {
    it("makes the Customer and a SETUP session on it, and hands back where to send them", async () => {
      const m = await migratedMember();
      const res = await membership.ownCardCaptureUrl(m.actor, URLS);
      expect(res).toEqual({ ok: true, url: "https://checkout.stripe.test/cs_setup_1" });

      // The customer carries the member id, so a row found in the Stripe
      // Dashboard can be traced back to a record here.
      expect(customersCreated[0]!.params).toEqual({ email: expect.stringContaining("migrated-"), name: "Ada Lovelace", metadata: { memberId: m.id } });

      // 🛑 `mode: "setup"`, WHICH IS THE WHOLE POINT. `mode: "subscription"`
      // here would take a year's money today from somebody nine months into a
      // year they have already paid for.
      const params = sessionsCreated[0]!.params;
      expect(params.mode).toBe("setup");
      expect(params.customer).toBe("cus_made_1");
      expect(params.metadata).toEqual({ memberId: m.id });
      expect(params.client_reference_id).toBe(m.id);
      expect(params.success_url).toBe(URLS.successUrl);
      expect(params.cancel_url).toBe(URLS.cancelUrl);
      // No line items and no price: nothing is being sold on this session.
      expect(params.line_items).toBeUndefined();

      // 🛑 AND A CURRENCY, WITHOUT WHICH STRIPE REFUSES THE SESSION OUTRIGHT.
      // A setup session names no Price, so nothing else on it says what money
      // is meant: the real API answers `parameter_missing: Missing required
      // param: currency` and Harbour hands the member back to the account page
      // having created a Customer and a Checkout Session for nothing. A fake
      // that validates no parameters says yes to a request the API says no to,
      // so the currency is asserted here.
      expect(params.currency, "Stripe refuses a setup session that names neither a currency nor payment_method_types").toBe("gbp");

      // 🛑 AND THE CUSTOMER IS NOT STORED YET. Storing it on the way out would
      // send an abandoned attempt down the PORTAL branch next time — a flow that
      // captures a card and starts no subscription, which is the one outcome
      // this path exists to avoid.
      const [row] = await db.select({ c: schema.members.stripeCustomerId }).from(schema.members).where(eq(schema.members.id, m.id));
      expect(row!.c).toBeNull();
    });

    it("takes that currency from the TIER, so the mandate matches what will be collected", async () => {
      // The currency is read in the same query as the Price, and for the same
      // reason: this card exists to pay the subscription that Price creates. A
      // literal "gbp" here would be right today and wrong the first time the
      // Society prices a tier in anything else — a mandate set up in one
      // currency to collect in another is the kind of wrong that surfaces a
      // year later, on somebody's renewal, with no way back.
      await db.update(schema.membershipTiers).set({ currency: "eur" }).where(eq(schema.membershipTiers.id, tierId));
      const m = await migratedMember();
      expect(await membership.ownCardCaptureUrl(m.actor, URLS)).toEqual({ ok: true, url: "https://checkout.stripe.test/cs_setup_1" });
      expect(sessionsCreated[0]!.params.currency).toBe("eur");
    });

    it("refuses BEFORE Stripe when the tier carries no Price, naming that and nothing else", async () => {
      // 🛑 A CARD SAVED AGAINST A TIER WITH NO PRICE IS WORSE THAN A REFUSAL:
      // nothing could collect on it, `awaitsCard` would stop asking (the card is
      // on file), and the omission would surface at the renewal that never
      // happened. Decision 9 in docs/membership-tiers.md — a tier whose Price
      // was never pasted in cannot be billed.
      await db.update(schema.membershipTiers).set({ stripePriceId: null }).where(eq(schema.membershipTiers.id, tierId));
      const m = await migratedMember();
      expect(await membership.ownCardCaptureUrl(m.actor, URLS)).toEqual({ ok: false, reason: "no_price" });
      expect(customersCreated, "and Stripe was never asked for anything").toHaveLength(0);
      expect(sessionsCreated).toHaveLength(0);
    });

    it("🛑 refuses an OVERDUE member outright — they are renewing, not adding a card", async () => {
      // A setup session anchors the subscription on a FUTURE renewal date, and
      // theirs has been and gone; the two ways round that are both wrong (charge
      // them a year under a button that said "add a card", or save the card, sell
      // nothing, and let them lapse holding it). So they are offered "Renew now"
      // instead, and this is the guard that stops a stale form or a hand-made
      // POST reaching setup mode anyway.
      const m = await migratedMember({ periodEnd: new Date(Date.now() - 10 * 86_400_000) });
      expect(await membership.ownCardCaptureUrl(m.actor, URLS)).toEqual({ ok: false, reason: "overdue" });
      expect(customersCreated, "no customer minted for a member who is not adding a card").toHaveLength(0);
      expect(sessionsCreated).toHaveLength(0);
    });

    it("names the tier the renewal is ON, so the ask and the POST cannot disagree", async () => {
      // `startJoin` takes a SLUG, and the button carries it as a hidden field.
      // Read from the member's own row rather than typed, so a member moved
      // between tiers renews on the one they actually hold.
      const m = await migratedMember({ periodEnd: new Date(Date.now() - 10 * 86_400_000) });
      const prompt = await membership.ownCardPrompt(m.id);
      expect(prompt.needed).toBe(true);
      expect(prompt.overdue).toBe(true);
      expect(prompt.tierSlug).toBe("uk-member");

      // And the pair: the same member inside their year is NOT overdue.
      const inYear = await migratedMember();
      const stillRunning = await membership.ownCardPrompt(inYear.id);
      expect(stillRunning.needed).toBe(true);
      expect(stillRunning.overdue).toBe(false);
    });

    it("keeps the Billing Portal for a member Stripe already knows", async () => {
      // Unchanged behaviour, asserted so the new branch cannot quietly swallow
      // it: a member with a customer has a subscription to manage as well as a
      // card to change, and the portal is the screen for both.
      const m = await migratedMember({ customerId: "cus_known" });
      expect(await membership.ownCardCaptureUrl(m.actor, URLS)).toEqual({ ok: true, url: "https://billing.stripe.test/cus_known" });
      expect(portalSessions[0]).toEqual({ customer: "cus_known", return_url: URLS.portalReturnUrl });
      expect(sessionsCreated, "no setup session for somebody who has a customer").toHaveLength(0);
    });

    it("answers `dormant` with no key", async () => {
      vi.resetModules();
      vi.stubEnv("STRIPE_SECRET_KEY", "");
      const dormant = await import("../../src/services/membership.js");
      const m = await migratedMember();
      expect(await dormant.ownCardCaptureUrl(m.actor, URLS)).toEqual({ ok: false, reason: "dormant" });
      expect(customersCreated, "nothing reached Stripe").toHaveLength(0);

      vi.resetModules();
      vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
      stripe = await import("../../src/services/stripe.js");
      membership = await import("../../src/services/membership.js");
    });

    it("answers `error`, not `dormant`, when Stripe refuses", async () => {
      // `dormant` means no key; with one, a refusal is Stripe's.
      const m = await migratedMember();
      sessionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");
      expect(await membership.ownCardCaptureUrl(m.actor, URLS)).toEqual({ ok: false, reason: "error" });
    });
  });

  // ── the planner: a setup session is not "no payment required" ──────────────

  describe("planSettlement", () => {
    it("reads a completed SETUP session as start_autorenewal rather than ignoring it", async () => {
      // 🛑 THE ORDERING GUARD. `checkout.session.completed` opened with
      // `if (payment_status === "no_payment_required" && mode !== "subscription")
      // return ignore` — and Stripe sends every setup session exactly that way.
      // Put the setup branch after it and every card a migrated member adds is
      // dropped in silence.
      const event = {
        type: "checkout.session.completed",
        data: {
          object: {
            id: "cs_x",
            mode: "setup",
            status: "complete",
            payment_status: "no_payment_required",
            customer: "cus_abc",
            setup_intent: "seti_abc",
            metadata: { memberId: "11111111-1111-4111-8111-111111111111" },
          },
        },
      };
      expect(stripe.planSettlement(event as never)).toEqual({
        kind: "start_autorenewal",
        setupIntentId: "seti_abc",
        customerId: "cus_abc",
        memberId: "11111111-1111-4111-8111-111111111111",
      });
    });

    it("ignores a setup session with no intent or no customer rather than half-applying it", () => {
      const event = { type: "checkout.session.completed", data: { object: { mode: "setup", status: "complete", payment_status: "no_payment_required", customer: "cus_abc" } } };
      expect(stripe.planSettlement(event as never)).toEqual({ kind: "ignore", reason: "setup session without a setup intent or a customer" });
    });
  });

  // ── the settlement: the card, and the subscription it starts ───────────────

  describe("applySettlement — start_autorenewal", () => {
    /** Walk the real journey: ask for the URL, then settle the session it made. */
    async function walk(m: { id: string; actor: { id: string; role: "member" } }) {
      const res = await membership.ownCardCaptureUrl(m.actor, URLS);
      expect(res.ok).toBe(true);
      const sessionId = [...setupSessions.keys()].at(-1)!;
      const event = { type: "checkout.session.completed", data: { object: setupSessions.get(sessionId) } };
      return { sessionId, applied: await stripe.applySettlement(stripe.planSettlement(event as never)) };
    }

    it("subscribes them from the renewal date they already had, and takes nothing today", async () => {
      const renews = new Date(Date.now() + 90 * 86_400_000);
      const m = await migratedMember({ periodEnd: renews });
      const { applied } = await walk(m);
      expect(applied).toEqual({ applied: "start_autorenewal", changed: 1 });

      // 🛑 THE TWO PARAMETERS THAT ARE THE RULING. The anchor is their existing
      // renewal date to the second; `"none"` is what stops Stripe raising a
      // pro-rata invoice for the gap between today and it.
      expect(subsCreated).toHaveLength(1);
      expect(subsCreated[0]!.params).toEqual({
        customer: "cus_made_1",
        items: [{ price: "price_uk" }],
        default_payment_method: "pm_saved",
        billing_cycle_anchor: Math.floor(renews.getTime() / 1000),
        proration_behavior: "none",
        metadata: { memberId: m.id, tierId, owedPennies: "0", owedCurrency: "gbp" },
      });
      // The guard against a create whose response was lost being retried into a
      // SECOND subscription — two charges a year, for ever.
      expect(subsCreated[0]!.opts?.idempotencyKey).toMatch(/^card-setup-seti_/);

      // The saved card became the customer's default, so every later renewal
      // collects without naming it again.
      expect(customersUpdated).toEqual([{ id: "cus_made_1", params: { invoice_settings: { default_payment_method: "pm_saved" } } }]);

      const [member] = await db.select({ c: schema.members.stripeCustomerId }).from(schema.members).where(eq(schema.members.id, m.id));
      expect(member!.c).toBe("cus_made_1");

      const row = await membershipRow(m.id);
      expect(row.stripeSubscriptionId).toBe("sub_made_1");
      // 🛑 `manual` → `auto`. This is the column `awaitsCard` reads, and the one
      // the account card draws "By card once you add one" from — leaving it
      // would go on asking a member who has just answered.
      expect(row.renewalType).toBe("auto");
      expect(row.cardBrand).toBe("visa");
      expect(row.cardLast4).toBe("4242");
      // 🛑 THE EXPIRY COMES OFF THE SAME SetupIntent, and this is the ONE moment
      // Harbour sees a migrated member's card at all — they have no renewal
      // behind them to have captured it at. Without it a migrated member would
      // have a card on file and no date, and so would never be warned that it
      // was about to run out.
      expect(row.cardExpMonth).toBe(10);
      expect(row.cardExpYear).toBe(2027);
      // Untouched: the year they paid for still ends when it ended.
      expect(row.currentPeriodEnd?.getTime()).toBe(renews.getTime());

      const [audit] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "membership.autorenewal_started"));
      expect(audit, "the office can see a machine did this").toBeTruthy();
      expect(audit!.subjectId).toBe(m.id);
      expect(audit!.subjectLabel).toBe("Ada Lovelace");
    });

    it("is idempotent — a redelivered event does not sell them a second subscription", async () => {
      // Stripe redelivers, and the success redirect races the webhook. Two
      // subscriptions on one member is two charges a year, for ever.
      const m = await migratedMember();
      const { sessionId } = await walk(m);
      const event = { type: "checkout.session.completed", data: { object: setupSessions.get(sessionId) } };
      const again = await stripe.applySettlement(stripe.planSettlement(event as never));

      expect(again).toEqual({ applied: "start_autorenewal", changed: 0 });
      expect(subsCreated, "still one").toHaveLength(1);
      const row = await membershipRow(m.id);
      expect(row.stripeSubscriptionId).toBe("sub_made_1");
    });

    it("saves the card but starts nothing if the renewal date passes MID-FLIGHT, and files it", async () => {
      // 🛑 A RACE, NOT THE ORDINARY OVERDUE CASE. An overdue member is offered
      // "Renew now" and `ownCardCaptureUrl` refuses them outright, so the only
      // way to reach this branch is for the date to pass between the ask and
      // the answer — asked while their year was still running, settled after
      // it ended. Stripe refuses a past `billing_cycle_anchor`, and the
      // alternative (no anchor) bills a year today, which is the charge they
      // were told would not happen. So the card is kept, nothing is sold, and
      // the office gets the entry.
      const m = await migratedMember({ periodEnd: new Date(Date.now() + 86_400_000) });
      const res = await membership.ownCardCaptureUrl(m.actor, URLS);
      expect(res.ok, "asked while the year was still running").toBe(true);
      await db.update(schema.memberships).set({ currentPeriodEnd: new Date(Date.now() - 3 * 86_400_000) }).where(eq(schema.memberships.memberId, m.id));

      const sessionId = [...setupSessions.keys()].at(-1)!;
      const event = { type: "checkout.session.completed", data: { object: setupSessions.get(sessionId) } };
      const applied = await stripe.applySettlement(stripe.planSettlement(event as never));
      expect(applied).toEqual({ applied: "start_autorenewal", changed: 0 });
      expect(subsCreated, "nobody was charged").toHaveLength(0);

      const row = await membershipRow(m.id);
      expect(row.cardLast4, "the card really is saved — saying otherwise would be false").toBe("4242");
      expect(row.stripeSubscriptionId).toBeNull();
      expect(row.renewalType, "and it is still not going to renew itself").toBe("manual");

      const [audit] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "membership.autorenewal_not_started"));
      expect(audit!.detail).toMatchObject({ reason: "the renewal date has already passed" });
    });

    it("files the same entry when the tier lost its Price between the ask and the answer", async () => {
      const m = await migratedMember();
      await membership.ownCardCaptureUrl(m.actor, URLS);
      await db.update(schema.membershipTiers).set({ stripePriceId: null }).where(eq(schema.membershipTiers.id, tierId));
      const sessionId = [...setupSessions.keys()].at(-1)!;
      const event = { type: "checkout.session.completed", data: { object: setupSessions.get(sessionId) } };
      await stripe.applySettlement(stripe.planSettlement(event as never));

      expect(subsCreated).toHaveLength(0);
      const [audit] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "membership.autorenewal_not_started"));
      expect(audit!.detail).toMatchObject({ reason: "the tier has no Stripe Price" });
    });

    it("🛑 never RE-POINTS the customer id when a second setup session lands", async () => {
      // `createCardSetupCheckout` mints a new Stripe Customer per attempt on
      // purpose, so two tabs make two customers. The settlement must not stamp
      // whichever arrives LAST: that leaves the member pointing at a customer
      // with a card and no subscription while the FIRST customer goes on
      // billing them, and the Billing Portal opens on the wrong one, shows no
      // subscription, and "Update payment method" edits a card nothing
      // collects.
      // 🛑 BOTH TABS OPEN BEFORE EITHER SETTLES — that IS the race. Asking for
      // the second URL after the first has settled takes the portal branch
      // instead (the member has a customer by then), which is the correct
      // behaviour and not this race.
      const m = await migratedMember();
      await membership.ownCardCaptureUrl(m.actor, URLS); // tab A
      const firstId = [...setupSessions.keys()].at(-1)!;
      await membership.ownCardCaptureUrl(m.actor, URLS); // tab B
      const secondId = [...setupSessions.keys()].at(-1)!;
      expect(setupSessions.get(firstId)!.customer).toBe("cus_made_1");
      expect(setupSessions.get(secondId)!.customer, "two attempts, two customers").toBe("cus_made_2");

      await stripe.applySettlement(stripe.planSettlement({ type: "checkout.session.completed", data: { object: setupSessions.get(firstId) } } as never));
      expect(subsCreated, "tab A bought the subscription").toHaveLength(1);

      const event = { type: "checkout.session.completed", data: { object: setupSessions.get(secondId) } };
      const applied = await stripe.applySettlement(stripe.planSettlement(event as never));

      expect(applied).toEqual({ applied: "start_autorenewal", changed: 0 });
      const [member] = await db.select({ c: schema.members.stripeCustomerId }).from(schema.members).where(eq(schema.members.id, m.id));
      expect(member!.c, "still the customer the subscription is on").toBe("cus_made_1");
      expect(subsCreated, "and no second subscription").toHaveLength(1);
      // 🛑 AND THE DEFAULT PAYMENT METHOD WAS NOT MOVED EITHER. Only tab A's
      // update stands; touching the loser is how the card and the billing come
      // apart.
      expect(customersUpdated.map((u) => u.id)).toEqual(["cus_made_1"]);
      // The office is told, because a member who pressed twice has one card
      // Stripe is holding and cannot use.
      const [audit] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "membership.autorenewal_not_started"));
      expect(audit!.detail).toMatchObject({ customerId: "cus_made_1", ignoredCustomerId: "cus_made_2" });
    });

    it("🛑 FILES a Stripe refusal before re-throwing it, and goes on asking for a card", async () => {
      // The throw is deliberate — the webhook 500s and Stripe retries — but if
      // every retry fails the member has a card on file and no subscription, so
      // the office needs an entry to work from.
      const m = await migratedMember({ periodEnd: new Date(Date.now() + 90 * 86_400_000) });
      await membership.ownCardCaptureUrl(m.actor, URLS);
      const sessionId = [...setupSessions.keys()].at(-1)!;
      subscriptionRefusal = new FakeStripeError("No such price: price_uk", "resource_missing");
      const event = { type: "checkout.session.completed", data: { object: setupSessions.get(sessionId) } };

      await expect(stripe.applySettlement(stripe.planSettlement(event as never)), "still re-thrown, so Stripe retries").rejects.toThrow(/No such price/);

      const [audit] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "membership.autorenewal_not_started"));
      expect(audit, "the office has an entry to act on").toBeTruthy();
      expect(String(audit!.detail!.reason)).toContain("Stripe refused the subscription");

      // 🛑 AND THE MEMBER IS STILL ASKED. `awaitsCard` must not exclude on
      // `hasCard`: the row's `card_last4` is written before the subscription is
      // requested, so it would silence the account card, step 2b and the
      // reminder at once, and they would lapse holding a card they were told
      // would keep their membership.
      const row = await membershipRow(m.id);
      expect(row.cardLast4, "the card really is on file").toBe("4242");
      expect(row.stripeSubscriptionId).toBeNull();
      expect((await membership.ownCardPrompt(m.id)).needed, "and the ask is still drawn").toBe(true);

      // Filed once, not once per retry: three days of Stripe's schedule must not
      // become three days of identical alarms.
      await expect(stripe.applySettlement(stripe.planSettlement(event as never))).rejects.toThrow();
      const all = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "membership.autorenewal_not_started"));
      expect(all).toHaveLength(1);
    });

    it("refuses an ARCHIVED record, exactly as every other settlement does", async () => {
      // Same rule as `activate_membership`: a webhook may not make an archived
      // person a member again, and it must not stamp a customer on them either.
      const m = await migratedMember();
      await membership.ownCardCaptureUrl(m.actor, URLS);
      await db.update(schema.members).set({ filingState: "archived" }).where(eq(schema.members.id, m.id));
      const sessionId = [...setupSessions.keys()].at(-1)!;
      const event = { type: "checkout.session.completed", data: { object: setupSessions.get(sessionId) } };
      expect(await stripe.applySettlement(stripe.planSettlement(event as never))).toEqual({ applied: "start_autorenewal", changed: 0 });

      expect(subsCreated).toHaveLength(0);
      const [member] = await db.select({ c: schema.members.stripeCustomerId }).from(schema.members).where(eq(schema.members.id, m.id));
      expect(member!.c, "no customer stamped on a filed record either").toBeNull();
      const [audit] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "membership.archived_payment"));
      expect(audit).toBeTruthy();
    });
  });

  // ── "Renew now": the overdue member's own path ─────────────────────────────

  describe("renewing instead of adding a card", () => {
    it("takes the card AND this year's fee in one subscription Checkout, and lands on a renewal", async () => {
      // 🛑 NO THIRD FLOW. This is `startJoin`'s signed-in branch, which is what
      // a member renewing has always used — an overdue member is sent down it
      // rather than given a second way of starting a subscription. Asserted
      // here because the button depends on it, and because of the LANDING: a
      // member who already holds a live membership is renewing, not joining.
      const m = await migratedMember({ periodEnd: new Date(Date.now() - 10 * 86_400_000) });
      const res = await membership.startJoin(m.actor, { tierSlug: "uk-member" }, { baseUrl: "https://harbour.test" });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.checkoutUrl, "a real Checkout Session, not a deferred offer").toBeTruthy();

      const params = sessionsCreated.at(-1)!.params;
      // `mode: "subscription"` — this one DOES charge, which is the difference
      // from the card ask and the whole of why the button is worded as it is.
      expect(params.mode).toBe("subscription");
      expect(params.line_items).toEqual([{ price: "price_uk", quantity: 1 }]);
      // No anchor and no proration: billed today, next renewal a year from
      // today. The setup path's two parameters are exactly what must NOT be here.
      expect(params.billing_cycle_anchor).toBeUndefined();
      expect(params.proration_behavior).toBeUndefined();
      expect(params.success_url, "a renewal, so not the welcome").toBe("https://harbour.test/account?renewed=1");
    });

    it("the settlement writes the customer, the subscription, `auto`, the card and the new period", async () => {
      // Everything the ruling asks the settlement to do, through the EXISTING
      // renewal verbs: `activate_membership` from the completed Checkout, then
      // `renew_membership` from the first invoice.
      const m = await migratedMember({ periodEnd: new Date(Date.now() - 10 * 86_400_000) });
      const [tier] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.id, tierId));
      subs.set("sub_renewal", { card: { brand: "visa", last4: "4242" } });

      await stripe.applySettlement({
        kind: "activate_membership",
        subscriptionId: "sub_renewal",
        customerId: "cus_renewal",
        memberId: m.id,
        tierId: tier!.id,
        rejoinMemberId: null,
        rejoinMarketingOptIn: false,
      });
      const nextYear = new Date(Date.now() + 365 * 86_400_000);
      await stripe.applySettlement({
        kind: "renew_membership",
        subscriptionId: "sub_renewal",
        currentPeriodEnd: nextYear,
        invoiceId: "in_renewal",
        billingReason: "subscription_create",
        amountPaidPennies: 5000,
      });

      const [member] = await db.select({ c: schema.members.stripeCustomerId }).from(schema.members).where(eq(schema.members.id, m.id));
      expect(member!.c).toBe("cus_renewal");
      const row = await membershipRow(m.id);
      expect(row.stripeSubscriptionId).toBe("sub_renewal");
      // 🛑 BOTH BRANCHES OF `activate_membership` WRITE `auto`. A migrated
      // member renewing takes the UPDATE branch, which is the entire population
      // this button exists for; left `manual` after a paid Checkout, the account
      // card would tell them their membership would not renew while a live
      // subscription was billing them for it.
      expect(row.renewalType).toBe("auto");
      expect(row.cardBrand).toBe("visa");
      expect(row.cardLast4).toBe("4242");
      expect(row.status).toBe("active");
      // The period really moved: a year from today, not the date that ran out.
      expect(row.currentPeriodEnd!.getTime()).toBe(nextYear.getTime());
      // And they are no longer asked for anything.
      expect((await membership.ownCardPrompt(m.id)).needed).toBe(false);
    });
  });

  describe("what a renewal must not do to a thirty-year member", () => {
    it("keeps `started_at`, so People does not read 'Joined today'", async () => {
      // A WordPress-imported row has a null subscription id, so treating "the
      // subscription id changed" as a restart would let the FIRST Stripe
      // payment of every migrated member overwrite a 2005 start with today. Not
      // internal: People's list and the record timeline both draw "Joined" from
      // this column.
      const joined = new Date("2005-04-01T00:00:00Z");
      const m = await migratedMember({ periodEnd: new Date(Date.now() - 10 * 86_400_000) });
      await db.update(schema.memberships).set({ startedAt: joined }).where(eq(schema.memberships.memberId, m.id));

      await stripe.applySettlement({
        kind: "activate_membership",
        subscriptionId: "sub_renewal",
        customerId: "cus_renewal",
        memberId: m.id,
        tierId,
        rejoinMemberId: null,
        rejoinMarketingOptIn: false,
      });

      const row = await membershipRow(m.id);
      expect(row.startedAt!.toISOString()).toBe(joined.toISOString());
      expect(row.stripeSubscriptionId, "the renewal still landed").toBe("sub_renewal");
    });

    it("does NOT welcome them to the Society, and does welcome a genuinely new member", async () => {
      // "Welcome to the Society" is guarded only by `alreadySent`, and no
      // imported member has ever had one, so the first "Renew now" of an overdue
      // migrated member is where a wrong welcome would go out. Asserted on the
      // communications ledger, which is what `alreadySent` reads and the
      // only durable trace with email dormant.
      const m = await migratedMember({ periodEnd: new Date(Date.now() - 10 * 86_400_000) });
      await db.update(schema.memberships).set({ startedAt: new Date("2005-04-01T00:00:00Z") }).where(eq(schema.memberships.memberId, m.id));
      await stripe.applySettlement({
        kind: "activate_membership",
        subscriptionId: "sub_renewal",
        customerId: "cus_renewal",
        memberId: m.id,
        tierId,
        rejoinMemberId: null,
        rejoinMarketingOptIn: false,
      });
      expect(systemEmails, "a renewal is not a welcome").not.toContain("membership-welcome");

      // 🛑 THE OTHER HALF, or this is just a deleted feature. A membership with
      // no start date behind it is somebody's first, and they are welcomed.
      const fresh = await migratedMember();
      await db.update(schema.memberships).set({ startedAt: null, status: "pending" }).where(eq(schema.memberships.memberId, fresh.id));
      await stripe.applySettlement({
        kind: "activate_membership",
        subscriptionId: "sub_first",
        customerId: "cus_first",
        memberId: fresh.id,
        tierId,
        rejoinMemberId: null,
        rejoinMarketingOptIn: false,
      });
      expect(systemEmails).toContain("membership-welcome");
    });

    it("sends the RENEWAL RECEIPT on the first invoice of a membership that already existed", async () => {
      // The welcome is rightly suppressed for a member of thirty years, but the
      // Society must not then take £50 and say nothing at all. Same receipt as
      // a `subscription_cycle` renewal, no new template.
      const m = await migratedMember({ periodEnd: new Date(Date.now() - 10 * 86_400_000) });
      await db.update(schema.memberships).set({ startedAt: new Date("2005-04-01T00:00:00Z") }).where(eq(schema.memberships.memberId, m.id));
      // The register — written by the nightly reconciler and by the import,
      // never by a settlement — is what says this membership pre-dates the
      // payment.
      await db.insert(schema.membershipPeriods).values({ memberId: m.id, tierId, startedAt: new Date("2005-04-01T00:00:00Z"), source: "harbour" });
      subs.set("sub_renewal", { card: { brand: "visa", last4: "4242" } });

      await stripe.applySettlement({
        kind: "activate_membership",
        subscriptionId: "sub_renewal",
        customerId: "cus_renewal",
        memberId: m.id,
        tierId,
        rejoinMemberId: null,
        rejoinMarketingOptIn: false,
      });
      await stripe.applySettlement({
        kind: "renew_membership",
        subscriptionId: "sub_renewal",
        currentPeriodEnd: new Date(Date.now() + 365 * 86_400_000),
        invoiceId: "in_renewal",
        // 🛑 THE FIRST INVOICE, not a cycle — which is the whole point. Stripe
        // sends `subscription_create` for the charge a Checkout makes, and for a
        // member who renews by hand once a year that is the only one they see.
        billingReason: "subscription_create",
        amountPaidPennies: 5000,
      });

      expect(systemEmails, "paid £50 and told so").toContain("membership-renewed");
      expect(systemEmails, "and still not welcomed to a Society they joined in 2005").not.toContain("membership-welcome");
    });

    it("still welcomes a first-time joiner on that same invoice, and does not receipt them", async () => {
      // 🛑 THE OTHER HALF, or the rule above is just "always send both". A
      // first-time joiner has no run in the register, so the first invoice stays
      // the welcome's and nothing else fires.
      const fresh = await migratedMember();
      await db.update(schema.memberships).set({ startedAt: null, status: "pending" }).where(eq(schema.memberships.memberId, fresh.id));
      subs.set("sub_first", { card: { brand: "visa", last4: "4242" } });

      await stripe.applySettlement({
        kind: "activate_membership",
        subscriptionId: "sub_first",
        customerId: "cus_first",
        memberId: fresh.id,
        tierId,
        rejoinMemberId: null,
        rejoinMarketingOptIn: false,
      });
      await stripe.applySettlement({
        kind: "renew_membership",
        subscriptionId: "sub_first",
        currentPeriodEnd: new Date(Date.now() + 365 * 86_400_000),
        invoiceId: "in_first",
        billingReason: "subscription_create",
        amountPaidPennies: 5000,
      });

      expect(systemEmails).toContain("membership-welcome");
      expect(systemEmails, "one email for one join").not.toContain("membership-renewed");
    });
  });

  describe("what a renewal POST may and may not carry", () => {
    it("🛑 renews on the tier the member HOLDS, not the one the form sent", async () => {
      // "Renew now" carries the tier in a hidden field, so
      // an overdue member on the £50 UK rate could edit it to the £35 student
      // one and renew at the cheaper rate. The row is the fact.
      const [cheap] = await db
        .insert(schema.membershipTiers)
        .values({ slug: "student", name: "Student member", pricePennies: 3500, billingInterval: "year", stripePriceId: "price_student" })
        .returning({ id: schema.membershipTiers.id });
      const m = await migratedMember({ periodEnd: new Date(Date.now() - 10 * 86_400_000) });

      const res = await membership.startJoin(m.actor, { tierSlug: "student" }, { baseUrl: "https://harbour.test" });
      expect(res.ok).toBe(true);
      expect(sessionsCreated.at(-1)!.params.line_items, "their own tier's Price, not the one they typed").toEqual([{ price: "price_uk", quantity: 1 }]);
      expect(cheap!.id).toBeTruthy();
    });

    it("🛑 refuses a CURRENT member with no subscription — which is every migrated one", async () => {
      // The guard is "holds a year still running", not "already being billed":
      // a membership imported from WordPress is `manual` with a renewal date and
      // NO subscription, so a billing guard would show a member paid up nine
      // months ahead Join on their own tier, a /join page quoting £50 with no
      // word that they are a member, and a Checkout Session.
      //
      // Three states, in one test, because the rule is the boundary between
      // them and any one of them alone can be satisfied by the wrong build.
      const current = await migratedMember(); // period ends in 90 days
      expect(await membership.startJoin(current.actor, { tierSlug: "uk-member" }, { baseUrl: "https://harbour.test" })).toEqual({
        ok: false,
        reason: "already_member",
      });
      expect(sessionsCreated, "nothing was sold to a member who has already paid for this year").toHaveLength(0);

      // OVERDUE — the exception, and the whole reason the guard is not simply
      // "has a membership". Their year is over, "Renew now" is what the account
      // card offers them, and this is the path it posts to.
      const overdue = await migratedMember({ periodEnd: new Date(Date.now() - 10 * 86_400_000) });
      const renewal = await membership.startJoin(overdue.actor, { tierSlug: "uk-member" }, { baseUrl: "https://harbour.test" });
      expect(renewal.ok, "an overdue member is here to renew, and must still be able to").toBe(true);
      expect(sessionsCreated).toHaveLength(1);

      // AND SOMEBODY WITH NO LIVE MEMBERSHIP IS AN ORDINARY JOINER. Without
      // this the refusal above could be a build that had stopped selling
      // memberships at all.
      const lapsed = await migratedMember();
      await db.update(schema.memberships).set({ status: "lapsed" }).where(eq(schema.memberships.memberId, lapsed.id));
      const rejoin = await membership.startJoin(lapsed.actor, { tierSlug: "uk-member" }, { baseUrl: "https://harbour.test" });
      expect(rejoin.ok, "a former member may join again").toBe(true);
      expect(sessionsCreated).toHaveLength(2);
    });

    it("🛑 renews on the tier the member HOLDS even when the form names another, for the overdue case too", async () => {
      // The tier comes from the live membership ROW rather than from "is a card
      // being asked for". Same rule as the hidden-field test above, asserted
      // through the row that decides it: a renewal is billed on what they hold,
      // whatever the hidden field says.
      await db
        .insert(schema.membershipTiers)
        .values({ slug: "intl-member", name: "International member", pricePennies: 6000, billingInterval: "year", stripePriceId: "price_intl" });
      const m = await migratedMember({ periodEnd: new Date(Date.now() - 10 * 86_400_000) });

      await membership.startJoin(m.actor, { tierSlug: "intl-member" }, { baseUrl: "https://harbour.test" });
      expect(sessionsCreated.at(-1)!.params.line_items).toEqual([{ price: "price_uk", quantity: 1 }]);
    });

    it("🛑 refuses a member who is ALREADY being billed, rather than selling a second year", async () => {
      // The renewal guard, and the half that costs money: a stale tab or a
      // back-button re-POST must not buy a second year today, after which
      // `activate_membership`'s `cancelMandates` would end the first
      // subscription with the unused months neither refunded nor recorded.
      const paying = await migratedMember();
      await db
        .update(schema.memberships)
        .set({ stripeSubscriptionId: "sub_live", renewalType: "auto", currentPeriodEnd: new Date(Date.now() + 300 * 86_400_000) })
        .where(eq(schema.memberships.memberId, paying.id));

      expect(await membership.startJoin(paying.actor, { tierSlug: "uk-member" }, { baseUrl: "https://harbour.test" })).toEqual({ ok: false, reason: "already_member" });
      expect(sessionsCreated, "nothing was sold").toHaveLength(0);
    });

    it("🛑 lets a member renew on a tier nobody can buy off the shelf", async () => {
      // `public_joinable = false` is the concessionary rate the office grants
      // (decision 6): a rule about strangers, not about the member already on
      // it, who must not be answered `bad_tier` at their own renewal.
      await db.update(schema.membershipTiers).set({ publicJoinable: false }).where(eq(schema.membershipTiers.id, tierId));
      const m = await migratedMember({ periodEnd: new Date(Date.now() - 10 * 86_400_000) });

      const res = await membership.startJoin(m.actor, { tierSlug: "uk-member" }, { baseUrl: "https://harbour.test" });
      expect(res.ok, "their own tier, whatever the shop window says").toBe(true);

      // And it is still off the shelf for everybody else.
      expect(await membership.startJoin(null, { tierSlug: "uk-member", firstName: "A", lastName: "B", email: `stranger-${n}@example.org` }, { baseUrl: "https://harbour.test" })).toEqual({
        ok: false,
        reason: "bad_tier",
      });
    });
  });

  describe("the free year's own ask", () => {
    it("offers card capture inside the free year, anchored at the day it ends", async () => {
      // Inside the free year the 60/30/7-day reminders ask for a card, so the
      // ask must lead somewhere: `/join?tier=<slug>` renders "You're already a
      // member" and no form, and without the account card's own button the
      // membership lapses at the end of the year the Society gave them.
      const freeUntil = new Date(Date.now() + 40 * 86_400_000);
      const m = await migratedMember({ periodEnd: freeUntil });
      await db.update(schema.memberships).set({ introductoryUntil: freeUntil }).where(eq(schema.memberships.memberId, m.id));

      // Step 2b still does not ask — it would quote a rate they are not paying
      // this year — but the account page does.
      expect((await membership.ownCardPrompt(m.id)).needed, "the wizard stays out of it").toBe(false);
      const summary = await account.getAccountSummary(m.actor);
      expect(summary!.membership!.awaitingCard).toBe(false);
      expect(summary!.membership!.freeYearCard, "the account card's own ask").toBe(true);

      const res = await membership.ownCardCaptureUrl(m.actor, URLS);
      expect(res.ok, "and it reaches setup-mode Checkout like anyone else's").toBe(true);

      const sessionId = [...setupSessions.keys()].at(-1)!;
      const event = { type: "checkout.session.completed", data: { object: setupSessions.get(sessionId) } };
      await stripe.applySettlement(stripe.planSettlement(event as never));

      // 🛑 ANCHORED AT THE END OF THE FREE YEAR, so nothing is taken during the
      // year the Society gave them and year two collects itself.
      expect(subsCreated).toHaveLength(1);
      expect(subsCreated[0]!.params.billing_cycle_anchor).toBe(Math.floor(freeUntil.getTime() / 1000));
      expect(subsCreated[0]!.params.proration_behavior).toBe("none");
    });
  });

  // ── the success redirect ───────────────────────────────────────────────────

  describe("claimOwnCardSetup", () => {
    it("settles the session the member has just come back from and states the two facts", async () => {
      // 🛑 SETTLED HERE AS WELL AS IN THE WEBHOOK. The member is looking at the
      // page NOW; a webhook landing ten seconds later would leave them reading a
      // screen that says nothing about the card they have just typed in.
      const renews = new Date(Date.now() + 90 * 86_400_000);
      const m = await migratedMember({ periodEnd: renews });
      const res = await membership.ownCardCaptureUrl(m.actor, URLS);
      expect(res.ok).toBe(true);
      const sessionId = [...setupSessions.keys()].at(-1)!;

      const saved = await membership.claimOwnCardSetup(m.actor, sessionId);
      expect(saved!.last4).toBe("4242");
      expect(saved!.renewsOn, "the date the confirmation promises").toBeTruthy();
      expect(subsCreated, "and the subscription was really created, not merely described").toHaveLength(1);

      // A second visit to the same success URL settles nothing further.
      await membership.claimOwnCardSetup(m.actor, sessionId);
      expect(subsCreated).toHaveLength(1);
    });

    it("refuses a session belonging to somebody else, however it was come by", async () => {
      // A success URL can be shared or replayed. Settling it as the reader would
      // attach another member's card to this page.
      const owner = await migratedMember();
      await membership.ownCardCaptureUrl(owner.actor, URLS);
      const sessionId = [...setupSessions.keys()].at(-1)!;
      const stranger = await migratedMember();

      expect(await membership.claimOwnCardSetup(stranger.actor, sessionId)).toBeNull();
      expect(subsCreated, "and nothing was settled on the way to refusing").toHaveLength(0);
    });

    it("promises no renewal when the subscription could not be created", async () => {
      // The confirmation's second sentence is a promise about a Stripe
      // subscription. With none, the page states the card and stops. Reached by
      // the same mid-flight race as the settlement test above — an overdue
      // member never gets this far.
      const m = await migratedMember({ periodEnd: new Date(Date.now() + 86_400_000) });
      await membership.ownCardCaptureUrl(m.actor, URLS);
      await db.update(schema.memberships).set({ currentPeriodEnd: new Date(Date.now() - 3 * 86_400_000) }).where(eq(schema.memberships.memberId, m.id));
      const sessionId = [...setupSessions.keys()].at(-1)!;

      const saved = await membership.claimOwnCardSetup(m.actor, sessionId);
      expect(saved).toEqual({ last4: "4242", renewsOn: null });
    });

    it("does not throw the member a 500 when Stripe refuses the subscription", async () => {
      // The settlement lets the refusal out, deliberately: the webhook then 500s
      // and Stripe retries for three days, which is the recovery we want. The
      // PAGE must not go with it — the card is saved and that is worth saying.
      const m = await migratedMember({ periodEnd: new Date(Date.now() + YEAR) });
      await membership.ownCardCaptureUrl(m.actor, URLS);
      const sessionId = [...setupSessions.keys()].at(-1)!;
      subscriptionRefusal = new FakeStripeError("Stripe is having a bad night", "api_error");

      const saved = await membership.claimOwnCardSetup(m.actor, sessionId);
      expect(saved, "the card is on file and that is worth saying; the renewal is not promised").toEqual({ last4: "4242", renewsOn: null });
    });
  });
});
