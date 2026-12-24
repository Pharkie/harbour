import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * 🛑 THE FIRST INVOICE CAN ARRIVE BEFORE THE CHECKOUT SESSION.
 *
 * For a subscription Checkout, Stripe GENERATES `invoice.payment_succeeded`
 * first — the session completes *because* the invoice paid — and webhook delivery
 * is best-effort, not ordered. Every renewal write matches on
 * `memberships.stripe_subscription_id`, and `activate_membership` is what stamps
 * that: null on a WordPress-imported row, last year's id on a rejoin. An invoice
 * that lands first matches nothing; answered 200 on `changed: 0`, Stripe never
 * retries it.
 *
 * What that would cost:
 *
 *  - a migrated member pressing "Renew now" comes out ACTIVE with the OLD renewal
 *    date, no card, and no receipt for the £50 just taken — and the nightly sweep
 *    lapses them inside the month and cancels the mandate they have just set up;
 *  - a first-time joiner comes out with a NULL renewal date, which reads as
 *    "indefinite": no reminders, no renewal, ever.
 *
 * Both orderings are asserted for all three join shapes, because a fix that works
 * one way round and not the other is the same bug wearing a different hat.
 *
 * 🛑 NOTHING HERE REACHES STRIPE OR SES. The SDK is faked (its `webhooks`
 * namespace is the genuine one, so signature verification is not itself a mock)
 * and `sendSystemEmail` is faked so sends can be counted with no key anywhere
 * near the test.
 */
const systemEmails: { key: string; to: string | string[] }[] = [];

/** What Stripe is holding, by subscription id. */
type FakeSub = {
  status: string;
  /** Seconds since the epoch — on the ITEM, which is where this API version puts it. */
  periodEnd: number;
  customer: string;
  metadata: Record<string, string>;
  defaultPaymentMethod?: string;
  card?: { brand: string; last4: string; exp_month: number; exp_year: number };
  latestInvoice?: { id: string; status: string; billing_reason: string; amount_paid: number };
};
const subs = new Map<string, FakeSub>();
/** Each customer's `invoice_settings.default_payment_method`, for the fallback
 *  `isSubscriptionDefaultCard` applies when the subscription names none. */
const customerDefaultPm = new Map<string, string | null>();

vi.mock("stripe", async (importActual) => {
  const actual = await importActual<typeof import("stripe")>();
  class FakeStripe {
    static errors = actual.default.errors;
    webhooks = actual.default.webhooks;
    subscriptions = {
      retrieve: async (id: string, opts?: { expand?: string[] }) => {
        // A subscription Stripe has never heard of answers as a cancelled one
        // rather than throwing: that is what `cancelOneMandate` reads to decide
        // there is nothing to cancel, and it keeps this fake free of error-class
        // impersonation that would only be testing itself.
        const s = subs.get(id) ?? { status: "canceled", periodEnd: 0, customer: "", metadata: {} };
        const expand = opts?.expand ?? [];
        return {
          id,
          status: s.status,
          customer: s.customer,
          metadata: s.metadata,
          // 🛑 THE PERIOD END IS ON THE ITEM. `Subscription.current_period_end`
          // does not exist in the pinned SDK, and a fake that offered it anyway
          // would let a wrong read pass.
          items: { data: [{ id: "si_1", current_period_end: s.periodEnd }] },
          // Stripe returns the OBJECT only where it was asked to expand it, and
          // the id string otherwise. Honouring that is what makes these tests
          // about the request the service makes rather than about a fake that
          // always answers in full.
          default_payment_method: s.card && expand.includes("default_payment_method") ? { id: s.defaultPaymentMethod ?? "pm_1", card: s.card } : (s.defaultPaymentMethod ?? null),
          latest_invoice: s.latestInvoice && expand.includes("latest_invoice") ? s.latestInvoice : (s.latestInvoice?.id ?? null),
        };
      },
      cancel: async (id: string) => {
        const s = subs.get(id);
        if (s) subs.set(id, { ...s, status: "canceled" });
        return { id, status: "canceled" };
      },
      update: async (id: string) => ({ id }),
    };
    customers = {
      retrieve: async (id: string) => ({ id, invoice_settings: { default_payment_method: customerDefaultPm.get(id) ?? null } }),
      update: async (id: string) => ({ id }),
    };
  }
  return { default: FakeStripe };
});

vi.mock("../../src/services/system-emails.js", () => ({
  resolveSystemEmail: async () => ({ subject: "Subject" }),
  sendSystemEmail: async (key: string, to: string | string[]) => {
    systemEmails.push({ key, to });
    // 🛑 `ok: true`, UNLIKE THE 3DS FILE'S FAKE, and deliberately: every
    // once-only guard in services/stripe.ts logs its `member_communications` row
    // only on a successful send, so a dormant fake would make "exactly one
    // receipt" untestable — two sends of a receipt nobody received is not the
    // behaviour under test. This is the production shape.
    return { result: { ok: true }, subject: "Subject", text: "Body", html: "<p>Body</p>" };
  },
}));

const WEBHOOK_SECRET = "whsec_harbour_fake_secret";
const YEAR = 365 * 24 * 3600;
const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("a first invoice that overtakes its Checkout Session", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let route: typeof import("../../src/pages/api/stripe/webhook.js");
  let lapse: typeof import("../../src/services/lapse-memberships.js");
  let RealStripe: typeof import("stripe").default;
  let n = 0;

  const post = (body: string) =>
    route.POST({
      request: new Request("http://localhost/api/stripe/webhook", {
        method: "POST",
        body,
        headers: { "content-type": "application/json", "stripe-signature": RealStripe.webhooks.generateTestHeaderString({ payload: body, secret: WEBHOOK_SECRET }) },
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any);

  beforeAll(async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", WEBHOOK_SECRET);
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    route = await import("../../src/pages/api/stripe/webhook.js");
    lapse = await import("../../src/services/lapse-memberships.js");
    RealStripe = (await vi.importActual<typeof import("stripe")>("stripe")).default;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.committeePositions).values({ title: "Membership Secretary", mailbox: "membership@example.org" });
    systemEmails.length = 0;
    subs.clear();
    customerDefaultPm.clear();
  });

  // ── The world, as Stripe and Harbour each hold it ──────────────────────────

  async function aTier(): Promise<string> {
    const [t] = await db
      .insert(schema.membershipTiers)
      .values({ slug: `uk-member-${++n}`, name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: `price_${n}` })
      .returning({ id: schema.membershipTiers.id });
    return t!.id;
  }

  async function aMember(email: string): Promise<string> {
    const [m] = await db.insert(schema.members).values({ email, firstName: "Aoife", lastName: "Brennan" }).returning({ id: schema.members.id });
    return m!.id;
  }

  /** The subscription Stripe made when Checkout completed, with its paid first
   *  invoice on it — which is the state the world is in for BOTH orderings. */
  function stripeHolds(sub: string, args: { customer: string; memberId: string; tierId: string; invoiceId: string; periodEnd: number }) {
    subs.set(sub, {
      status: "active",
      periodEnd: args.periodEnd,
      customer: args.customer,
      metadata: { memberId: args.memberId, tierId: args.tierId },
      defaultPaymentMethod: "pm_new",
      card: { brand: "visa", last4: "4242", exp_month: 10, exp_year: new Date().getUTCFullYear() + 3 },
      latestInvoice: { id: args.invoiceId, status: "paid", billing_reason: "subscription_create", amount_paid: 5000 },
    });
  }

  /** `invoice.payment_succeeded` in the shape this API version sends it: the
   *  subscription and its metadata snapshot live under `parent`. */
  const invoicePaid = (args: { invoiceId: string; sub: string; customer: string; memberId: string; tierId: string; periodEnd: number; amount?: number; owed?: number }) =>
    JSON.stringify({
      id: `evt_${args.invoiceId}`,
      type: "invoice.payment_succeeded",
      data: {
        object: {
          id: args.invoiceId,
          customer: args.customer,
          created: Math.floor(Date.now() / 1000),
          parent: { type: "subscription_details", subscription_details: { subscription: args.sub, metadata: { memberId: args.memberId, tierId: args.tierId, ...(args.owed != null ? { owedPennies: String(args.owed), owedCurrency: "gbp" } : {}) } } },
          billing_reason: "subscription_create",
          amount_paid: args.amount ?? 5000,
          currency: "gbp",
          lines: { data: [{ period: { end: args.periodEnd } }] },
        },
      },
    });

  const sessionCompleted = (args: { sub: string; customer: string; memberId: string; tierId: string; rejoin?: boolean; amount?: number; owed?: number }) =>
    JSON.stringify({
      id: `evt_cs_${args.sub}`,
      type: "checkout.session.completed",
      data: {
        object: {
          id: `cs_${args.sub}`,
          mode: "subscription",
          payment_status: "paid",
          created: Math.floor(Date.now() / 1000),
          subscription: args.sub,
          customer: args.customer,
          client_reference_id: args.memberId,
          amount_total: args.amount ?? 5000,
          currency: "gbp",
          metadata: { memberId: args.memberId, tierId: args.tierId, ...(args.owed != null ? { owedPennies: String(args.owed), owedCurrency: "gbp" } : {}), ...(args.rejoin ? { rejoinMemberId: args.memberId, rejoinMarketingOptIn: "1" } : {}) },
        },
      },
    });

  const membershipOf = async (memberId: string) => {
    const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, memberId));
    return row!;
  };
  const sends = (key: string) => systemEmails.filter((e) => e.key === key);

  // ── 1. The migrated member pressing "Renew now" ────────────────────────────

  /**
   * A member the WordPress import made: a membership row with a start date years
   * back, a renewal date already past, and NO Stripe subscription — the shape
   * ~700 records are in, and the population "Renew now" was built for.
   */
  async function anOverdueMigratedMember(): Promise<{ memberId: string; tierId: string }> {
    const tierId = await aTier();
    const memberId = await aMember(`renew-now-${n}@example.org`);
    await db.insert(schema.memberships).values({
      memberId,
      tierId,
      status: "active",
      renewalType: "manual",
      startedAt: new Date("2005-04-01"),
      currentPeriodEnd: new Date(Date.now() - 3 * 24 * 3600 * 1000),
    });
    // The register the reconciler and the import write, and no settlement does.
    // It is what tells a renewal from somebody's first membership.
    await db.insert(schema.membershipPeriods).values({ memberId, tierId, startedAt: new Date("2005-04-01"), endedAt: new Date(Date.now() - 3 * 24 * 3600 * 1000), source: "wp-import" });
    return { memberId, tierId };
  }

  it("settles a migrated member's renewal in full when the INVOICE lands first", async () => {
    const { memberId, tierId } = await anOverdueMigratedMember();
    const periodEnd = Math.floor(Date.now() / 1000) + YEAR;
    stripeHolds("sub_renew", { customer: "cus_renew", memberId, tierId, invoiceId: "in_renew", periodEnd });

    // 🛑 THE INVOICE, ON ITS OWN, BEFORE THE SESSION: `changed: 0` here would
    // leave everything below wrong.
    const res = await post(invoicePaid({ invoiceId: "in_renew", sub: "sub_renew", customer: "cus_renew", memberId, tierId, periodEnd }));
    expect(res.status).toBe(200);
    expect((await res.json()).changed).toBe(1);

    const row = await membershipOf(memberId);
    expect(row.status).toBe("active");
    expect(row.stripeSubscriptionId).toBe("sub_renew");
    expect(row.renewalType).toBe("auto");
    // The renewal date is the one the member just bought, not the one that had
    // already passed — which is the difference between a member and a lapse.
    expect(Math.floor(row.currentPeriodEnd!.getTime() / 1000)).toBe(periodEnd);
    // The card the account page prints and the expiring-card notice counts down.
    // All FOUR columns: the account page prints the brand beside the last four
    // ("Visa ·· 4242"), and `membership-card-expiring` is due about a month
    // before exp_month/exp_year — so a half-written card is a wrong screen and a
    // notice that fires on the wrong day. A real subscription Checkout fills all
    // four from Stripe's own payload.
    expect(row.cardBrand).toBe("visa");
    expect(row.cardLast4).toBe("4242");
    expect(row.cardExpMonth).toBe(10);
    expect(row.cardExpYear).toBe(new Date().getUTCFullYear() + 3);
    // 🛑 AND THE RECEIPT FOR THE MONEY. Exactly one, and NOT the welcome: a
    // member of twenty years has not just joined the Society.
    expect(sends("membership-renewed")).toHaveLength(1);
    expect(sends("membership-welcome")).toHaveLength(0);
    // 🛑 THE START DATE SURVIVES. People's list and the member's own timeline
    // both draw "Joined" from it, and a founding member must not read "today".
    expect(row.startedAt!.getUTCFullYear()).toBe(2005);
  });

  it("is the same membership whichever order the two events arrive in", async () => {
    const { memberId, tierId } = await anOverdueMigratedMember();
    const periodEnd = Math.floor(Date.now() / 1000) + YEAR;
    stripeHolds("sub_order", { customer: "cus_order", memberId, tierId, invoiceId: "in_order", periodEnd });

    // Session first — the ordering everything was written for.
    await post(sessionCompleted({ sub: "sub_order", customer: "cus_order", memberId, tierId }));
    const afterSession = await membershipOf(memberId);
    // 🛑 COMPLETE FROM THE SESSION ALONE: the renewal date, the card and the
    // receipt must not wait on the invoice event, or a rejoin, whose invoice is
    // deliberately not adopted, gets none of them if that delivery goes astray.
    expect(Math.floor(afterSession.currentPeriodEnd!.getTime() / 1000)).toBe(periodEnd);
    expect(afterSession.cardLast4).toBe("4242");
    expect(sends("membership-renewed")).toHaveLength(1);

    // Then the invoice, as Stripe would deliver it.
    await post(invoicePaid({ invoiceId: "in_order", sub: "sub_order", customer: "cus_order", memberId, tierId, periodEnd }));
    const afterInvoice = await membershipOf(memberId);
    expect(afterInvoice.status).toBe("active");
    expect(Math.floor(afterInvoice.currentPeriodEnd!.getTime() / 1000)).toBe(periodEnd);
    // 🛑 ONE RECEIPT, NOT TWO. The once-only key is the invoice id, so whichever
    // of the two settlements gets there first sends it and the other finds it
    // logged.
    expect(sends("membership-renewed")).toHaveLength(1);
  });

  it("does not lapse the member it has just been paid for", async () => {
    // 🛑 THE HARM AT THE END OF THE CHAIN, AND THE REASON THIS IS A 🔴. The old
    // renewal date survived the payment, so the nightly sweep found a membership
    // three days past its end, waited out the grace period, marked it lapsed —
    // and `cancelMandateForLapsedMembership` then ended the mandate the member
    // had set up 25 days earlier. Nobody would have been looking.
    const { memberId, tierId } = await anOverdueMigratedMember();
    const periodEnd = Math.floor(Date.now() / 1000) + YEAR;
    stripeHolds("sub_lapse", { customer: "cus_lapse", memberId, tierId, invoiceId: "in_lapse", periodEnd });

    await post(invoicePaid({ invoiceId: "in_lapse", sub: "sub_lapse", customer: "cus_lapse", memberId, tierId, periodEnd }));

    const report = await lapse.runLapseMemberships({ now: new Date(Date.now() + 25 * 24 * 3600 * 1000), graceDaysOverride: 20, force: true });
    expect(report.lapsed).toBe(0);
    expect((await membershipOf(memberId)).status).toBe("active");
    // And the mandate is untouched: it is what will collect next year.
    expect(subs.get("sub_lapse")!.status).toBe("active");
  });

  // ── 2. The first-time joiner ───────────────────────────────────────────────

  it("gives a first-time joiner a renewal date and a welcome, not silence and no date", async () => {
    // `ensureMembershipRow` writes a PENDING row before Checkout opens, so this
    // is what the invoice finds when it overtakes the session.
    const tierId = await aTier();
    const memberId = await aMember(`joiner-${n}@example.org`);
    await db.insert(schema.memberships).values({ memberId, tierId, status: "pending", renewalType: "manual" });
    const periodEnd = Math.floor(Date.now() / 1000) + YEAR;
    stripeHolds("sub_join", { customer: "cus_join", memberId, tierId, invoiceId: "in_join", periodEnd });

    await post(invoicePaid({ invoiceId: "in_join", sub: "sub_join", customer: "cus_join", memberId, tierId, periodEnd }));

    const row = await membershipOf(memberId);
    expect(row.status).toBe("active");
    // 🛑 NULL HERE MEANT "INDEFINITE", NOT "OVERDUE" — so the old behaviour was
    // not a lapse but something quieter: a member who would never be reminded and
    // never be renewed, and nothing anywhere would have looked wrong.
    expect(Math.floor(row.currentPeriodEnd!.getTime() / 1000)).toBe(periodEnd);
    expect(row.cardLast4).toBe("4242");
    // A genuine first-timer's money is acknowledged by the welcome, and the
    // register has no earlier run to make this a renewal.
    expect(sends("membership-welcome")).toHaveLength(1);
    expect(sends("membership-renewed")).toHaveLength(0);
  });

  // ── 3. The rejoin ──────────────────────────────────────────────────────────

  it("leaves an archived rejoiner to the SESSION, and the session then settles it whole", async () => {
    // 🛑 THE ADOPTION MUST NOT UN-ARCHIVE ANYBODY. `rejoinMemberId` is the one
    // marker that can, it is minted on the Checkout Session by the join flow, and
    // an invoice never carries it — so an archived member's invoice settles
    // nothing and waits. The session then does the whole job, renewal date, card
    // and receipt included, because `activate_membership` does not depend on the
    // invoice event to finish.
    const tierId = await aTier();
    const memberId = await aMember(`rejoin-${n}@example.org`);
    await db.update(schema.members).set({ filingState: "archived" }).where(eq(schema.members.id, memberId));
    await db.insert(schema.memberships).values({ memberId, tierId, status: "cancelled", renewalType: "manual", startedAt: new Date("2019-01-01") });
    await db.insert(schema.membershipPeriods).values({ memberId, tierId, startedAt: new Date("2019-01-01"), endedAt: new Date("2024-01-01"), source: "wp-import" });
    const periodEnd = Math.floor(Date.now() / 1000) + YEAR;
    stripeHolds("sub_rejoin", { customer: "cus_rejoin", memberId, tierId, invoiceId: "in_rejoin", periodEnd });

    const first = await post(invoicePaid({ invoiceId: "in_rejoin", sub: "sub_rejoin", customer: "cus_rejoin", memberId, tierId, periodEnd }));
    expect((await first.json()).changed).toBe(0);
    expect((await membershipOf(memberId)).status).toBe("cancelled");

    await post(sessionCompleted({ sub: "sub_rejoin", customer: "cus_rejoin", memberId, tierId, rejoin: true }));
    const row = await membershipOf(memberId);
    expect(row.status).toBe("active");
    expect(row.stripeSubscriptionId).toBe("sub_rejoin");
    expect(Math.floor(row.currentPeriodEnd!.getTime() / 1000)).toBe(periodEnd);
    expect(row.cardLast4).toBe("4242");
    // A rejoiner has a run in the register, so this is a renewal receipt and not
    // a welcome — the same rule the migrated member gets.
    expect(sends("membership-renewed")).toHaveLength(1);
    expect(sends("membership-welcome")).toHaveLength(0);
  });

  // ── 4. What the adoption refuses ───────────────────────────────────────────

  describe("🛑 a payment that did not match the tier is refused whichever event arrives first", () => {
    const refusals = () => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "payment.amount_mismatch"));

    it("a refused Session is not activated by its own first invoice, and the office hears once", async () => {
      const tierId = await aTier();
      const memberId = await aMember(`cheap-${n}@example.org`);
      const periodEnd = Math.floor(Date.now() / 1000) + YEAR;
      stripeHolds("sub_cheap", { customer: "cus_cheap", memberId, tierId, invoiceId: "in_cheap", periodEnd });

      expect((await (await post(sessionCompleted({ sub: "sub_cheap", customer: "cus_cheap", memberId, tierId, amount: 100 }))).json()).changed).toBe(0);
      await post(invoicePaid({ invoiceId: "in_cheap", sub: "sub_cheap", customer: "cus_cheap", memberId, tierId, periodEnd, amount: 100 }));
      expect(await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, memberId))).toHaveLength(0);
      expect(await refusals()).toHaveLength(1);
    });

    it("invoice first (the usual order): refused there, and the Session then adds nothing", async () => {
      const tierId = await aTier();
      const memberId = await aMember(`cheap2-${n}@example.org`);
      const periodEnd = Math.floor(Date.now() / 1000) + YEAR;
      stripeHolds("sub_cheap2", { customer: "cus_cheap2", memberId, tierId, invoiceId: "in_cheap2", periodEnd });

      await post(invoicePaid({ invoiceId: "in_cheap2", sub: "sub_cheap2", customer: "cus_cheap2", memberId, tierId, periodEnd, amount: 100 }));
      await post(sessionCompleted({ sub: "sub_cheap2", customer: "cus_cheap2", memberId, tierId, amount: 100 }));
      expect(await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, memberId))).toHaveLength(0);
      expect(await refusals()).toHaveLength(1);
    });

    it("🛑 the £0 first invoice of an auto-renewal subscription that overtakes the row's stamp is not a mismatch", async () => {
      const tierId = await aTier();
      const memberId = await aMember(`autorenew-${n}@example.org`);
      const periodEnd = Math.floor(Date.now() / 1000) + YEAR;
      stripeHolds("sub_auto", { customer: "cus_auto", memberId, tierId, invoiceId: "in_auto", periodEnd });
      await post(invoicePaid({ invoiceId: "in_auto", sub: "sub_auto", customer: "cus_auto", memberId, tierId, periodEnd, amount: 0, owed: 0 }));
      expect(await refusals()).toHaveLength(0);
      // Without the stamp the same invoice reads as a £0 payment for a £50 tier.
      await post(invoicePaid({ invoiceId: "in_auto2", sub: "sub_auto2", customer: "cus_auto", memberId, tierId, periodEnd, amount: 0 }));
      expect(await refusals()).toHaveLength(1);
    });

    it("a member who paid the price the page showed is activated although the tier's price has since moved", async () => {
      const tierId = await aTier();
      await db.update(schema.membershipTiers).set({ pricePennies: 6000 }).where(eq(schema.membershipTiers.id, tierId));
      const memberId = await aMember(`moved-${n}@example.org`);
      const periodEnd = Math.floor(Date.now() / 1000) + YEAR;
      stripeHolds("sub_moved", { customer: "cus_moved", memberId, tierId, invoiceId: "in_moved", periodEnd });

      await post(invoicePaid({ invoiceId: "in_moved", sub: "sub_moved", customer: "cus_moved", memberId, tierId, periodEnd, owed: 5000 }));
      await post(sessionCompleted({ sub: "sub_moved", customer: "cus_moved", memberId, tierId, owed: 5000 }));
      expect((await membershipOf(memberId)).status).toBe("active");
      expect(await refusals()).toHaveLength(0);
    });
  });

  it("adopts nothing from a LATER cycle's invoice, which is a different question", async () => {
    // Scoped to `subscription_create`, the ordering window. A cycle invoice for a
    // subscription no row carries means a row whose id was lost, and re-pointing
    // somebody's membership on the strength of it is a claim this cannot support.
    const { memberId, tierId } = await anOverdueMigratedMember();
    const periodEnd = Math.floor(Date.now() / 1000) + YEAR;
    stripeHolds("sub_cycle", { customer: "cus_cycle", memberId, tierId, invoiceId: "in_cycle", periodEnd });

    const body = JSON.parse(invoicePaid({ invoiceId: "in_cycle", sub: "sub_cycle", customer: "cus_cycle", memberId, tierId, periodEnd }));
    body.data.object.billing_reason = "subscription_cycle";
    const res = await post(JSON.stringify(body));
    expect((await res.json()).changed).toBe(0);
    expect((await membershipOf(memberId)).stripeSubscriptionId).toBeNull();
  });

  it("adopts nothing from an invoice that names nobody Harbour knows", async () => {
    // A subscription created in the Dashboard carries no Harbour metadata and its
    // customer is on no record. There is nothing to settle and nothing to guess.
    const res = await post(
      JSON.stringify({
        id: "evt_stranger",
        type: "invoice.payment_succeeded",
        data: {
          object: {
            id: "in_stranger",
            customer: "cus_stranger",
            created: Math.floor(Date.now() / 1000),
            parent: { type: "subscription_details", subscription_details: { subscription: "sub_stranger", metadata: {} } },
            billing_reason: "subscription_create",
            amount_paid: 5000,
            lines: { data: [{ period: { end: Math.floor(Date.now() / 1000) + YEAR } }] },
          },
        },
      }),
    );
    expect(res.status).toBe(200);
    expect((await res.json()).changed).toBe(0);
  });

  it("settles nothing, and does not 500, on metadata naming a member who does not exist", async () => {
    // 🛑 THE METADATA IS A STRING OFF AN EVENT PAYLOAD. A value that is not a
    // UUID makes Postgres throw on the comparison; one that IS a UUID but names
    // nobody would reach the INSERT and violate the foreign key. Either way the
    // webhook 500s and Stripe then retries, for three days, an event that can
    // never settle — so both are checked against the register first.
    for (const memberId of ["not-a-uuid", "11111111-1111-4111-8111-111111111111"]) {
      const res = await post(
        JSON.stringify({
          id: `evt_ghost_${memberId}`,
          type: "invoice.payment_succeeded",
          data: {
            object: {
              id: `in_ghost_${memberId}`,
              customer: "cus_ghost",
              created: Math.floor(Date.now() / 1000),
              parent: { type: "subscription_details", subscription_details: { subscription: `sub_ghost_${memberId}`, metadata: { memberId, tierId: "also-not-real" } } },
              billing_reason: "subscription_create",
              amount_paid: 5000,
              lines: { data: [{ period: { end: Math.floor(Date.now() / 1000) + YEAR } }] },
            },
          },
        }),
      );
      expect(res.status, memberId).toBe(200);
      expect((await res.json()).changed, memberId).toBe(0);
    }
  });

  it.each(["erased", "merged"])("acknowledges a late Checkout for a %s rejoiner without granting a membership", async (state) => {
    const tierId = await aTier();
    const memberId = await aMember(`closed-${n}@example.org`);
    if (state === "erased") {
      await db.delete(schema.members).where(eq(schema.members.id, memberId));
    } else {
      const survivor = await aMember(`survivor-${n}@example.org`);
      await db.update(schema.members).set({ deletedAt: new Date(), mergedIntoId: survivor, filingState: "archived" }).where(eq(schema.members.id, memberId));
    }
    const body = sessionCompleted({ sub: "sub_closed", customer: "cus_closed", memberId, tierId, rejoin: true });

    const res = await post(body);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ settlement: "activate_membership", changed: 0 });
    expect(await db.select().from(schema.memberships).where(eq(schema.memberships.stripeSubscriptionId, "sub_closed"))).toHaveLength(0);
    expect(await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.rejoined"))).toHaveLength(0);
    await post(body);
    expect(systemEmails).toEqual([{ key: "payment-held-office", to: "membership@example.org" }]);
    if (state === "erased") {
      const [audit] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "membership.missing_member_payment"));
      expect(audit).toMatchObject({ subjectId: null, subjectLabel: null, detail: { heldPaymentNoticeKey: "sub_closed", paidPennies: 5000 } });
      expect(JSON.stringify(audit)).not.toContain(memberId);
    }
  });

  it("keeps the payment but refuses to adopt an erased member's first invoice through its customer", async () => {
    const tierId = await aTier();
    const memberId = await aMember(`erased-${n}@example.org`);
    await db.delete(schema.members).where(eq(schema.members.id, memberId));
    const other = await aMember(`other-${n}@example.org`);
    const customer = "cus_elsewhere";
    await db.update(schema.members).set({ stripeCustomerId: customer }).where(eq(schema.members.id, other));

    const body = invoicePaid({ invoiceId: "in_erased", sub: "sub_erased", customer, memberId, tierId, periodEnd: Math.floor(Date.now() / 1000) + YEAR });
    const res = await post(body);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ settlement: "renew_membership", changed: 0 });
    expect(await db.select().from(schema.memberships).where(eq(schema.memberships.stripeSubscriptionId, "sub_erased"))).toHaveLength(0);
    await post(body);
    const ledger = await db.select().from(schema.contributions).where(eq(schema.contributions.stripeInvoiceId, "in_erased"));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.memberId).toBeNull();
    const [audit] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "membership.missing_member_payment"));
    expect(audit).toMatchObject({ subjectId: null, subjectLabel: null, detail: { heldPaymentNoticeKey: "sub_erased", stripePaymentRef: "in_erased", paidPennies: 5000 } });
    expect(JSON.stringify(audit)).not.toContain(memberId);
    await post(sessionCompleted({ sub: "sub_erased", customer, memberId, tierId }));
    expect(systemEmails).toEqual([{ key: "payment-held-office", to: "membership@example.org" }]);
    const all = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "membership.missing_member_payment"));
    expect(all.map((row) => row.detail?.effect).sort()).toEqual(["activate_membership", "renew_membership"]);
    expect(JSON.stringify(all)).not.toContain(memberId);
  });

  it("returns a retryable response for a different foreign key failure", async () => {
    const memberId = await aMember(`real-${n}@example.org`);
    const tierId = crypto.randomUUID();
    const body = sessionCompleted({ sub: "sub_retry", customer: "cus_retry", memberId, tierId });

    expect((await post(body)).status).toBe(500);
    await db.insert(schema.membershipTiers).values({ id: tierId, slug: "retry", name: "Retry", pricePennies: 5000, billingInterval: "year" });

    const retry = await post(body);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ settlement: "activate_membership", changed: 1 });
  });

  // ── 5. The card the event names is not always the card that collects ───────

  it("keeps the card the subscription actually collects on, not the last one an event named", async () => {
    // 🛑 `attached` for the new card (1111), then an `automatically_updated` for
    // the OLD one (9999) — the networks reissuing a card the member has already
    // replaced. The row must not end up naming 9999, or the account page shows a
    // card the member does not recognise and the expiring-card notice counts
    // down the wrong date.
    const tierId = await aTier();
    const memberId = await aMember(`card-${n}@example.org`);
    await db.update(schema.members).set({ stripeCustomerId: "cus_card" }).where(eq(schema.members.id, memberId));
    await db.insert(schema.memberships).values({ memberId, tierId, status: "active", renewalType: "auto", stripeSubscriptionId: "sub_card", currentPeriodEnd: new Date(Date.now() + YEAR * 1000) });
    subs.set("sub_card", { status: "active", periodEnd: Math.floor(Date.now() / 1000) + YEAR, customer: "cus_card", metadata: {}, defaultPaymentMethod: "pm_new" });

    const pmEvent = (type: string, id: string, last4: string) =>
      JSON.stringify({ id: `evt_${id}`, type, data: { object: { id, type: "card", customer: "cus_card", card: { brand: "visa", last4, exp_month: 10, exp_year: new Date().getUTCFullYear() + 4 } } } });

    // The card the member just put on file in the portal, and which Stripe has
    // made the subscription's default.
    await post(pmEvent("payment_method.attached", "pm_new", "1111"));
    expect((await membershipOf(memberId)).cardLast4).toBe("1111");

    // The superseded card, reissued by the network, arriving afterwards.
    const res = await post(pmEvent("payment_method.automatically_updated", "pm_old", "9999"));
    expect((await res.json()).changed).toBe(0);
    expect((await membershipOf(memberId)).cardLast4).toBe("1111");
  });

  it("takes a first card with no subscription to compare it against", async () => {
    // The migrated member's setup-mode capture: the card is attached before
    // anything collects on it, so there is no default to check it against and
    // refusing would leave their account page blank until the first renewal.
    const tierId = await aTier();
    const memberId = await aMember(`first-card-${n}@example.org`);
    await db.update(schema.members).set({ stripeCustomerId: "cus_first" }).where(eq(schema.members.id, memberId));
    await db.insert(schema.memberships).values({ memberId, tierId, status: "active", renewalType: "manual", currentPeriodEnd: new Date(Date.now() + YEAR * 1000) });

    await post(
      JSON.stringify({
        id: "evt_first_card",
        type: "payment_method.attached",
        data: { object: { id: "pm_first", type: "card", customer: "cus_first", card: { brand: "visa", last4: "4242", exp_month: 1, exp_year: new Date().getUTCFullYear() + 2 } } },
      }),
    );
    expect((await membershipOf(memberId)).cardLast4).toBe("4242");
  });
});
