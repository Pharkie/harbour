import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// applySettlement is the most consequence-heavy code in the app: it turns a
// verified Stripe event into the single money/membership DB change. Idempotency
// (re-delivered webhooks), the registration-fee → feePaid side-effect, and guest
// materialisation can't be exercised with mocks — they need real rows + the
// unique-ish update guard. Skipped when no test DB is reachable.

// Off (the suite's own state) unless a test needs an email to leave.
let emailLeaves = false;
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return { ...actual, sendEmail: async (msg: Parameters<typeof actual.sendEmail>[0]) => (emailLeaves ? ({ ok: true, id: "ses_test" } as const) : actual.sendEmail(msg)) };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("applySettlement (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let applySettlement: typeof import("../../src/services/stripe.js")["applySettlement"];
  let schema: typeof import("../../src/db/schema/index.js");

  beforeAll(async () => {
    db = await getTestDb();
    ({ applySettlement } = await import("../../src/services/stripe.js"));
    schema = await import("../../src/db/schema/index.js");
  });

  beforeEach(() => resetDb());
  afterAll(() => resetDb());

  async function aMember(email = "buyer@example.org") {
    const [m] = await db.insert(schema.members).values({ email, firstName: "Buy", lastName: "Er" }).returning();
    return m!;
  }
  async function aContribution(values: Partial<typeof schema.contributions.$inferInsert> & { type: typeof schema.contributions.$inferInsert["type"] }) {
    const [c] = await db.insert(schema.contributions).values({ amountPennies: 5000, status: "pending", ...values }).returning();
    return c!;
  }

  it("flips a pending contribution to succeeded — and a re-delivered event is a no-op", async () => {
    const m = await aMember();
    const c = await aContribution({ memberId: m.id, type: "donation" });

    const first = await applySettlement({ kind: "settle_contribution", contributionId: c.id, paymentIntentId: "pi_1", invoiceId: null, customerEmail: null, customerName: null });
    expect(first.changed).toBe(1);
    const [after] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, c.id));
    expect(after!.status).toBe("succeeded");
    expect(after!.stripePaymentIntentId).toBe("pi_1");

    // Re-deliver the same event: the guarded UPDATE matches nothing.
    const second = await applySettlement({ kind: "settle_contribution", contributionId: c.id, paymentIntentId: "pi_1", invoiceId: null, customerEmail: null, customerName: null });
    expect(second.changed).toBe(0);
  });

  it("settling a registration_fee contribution also marks the renewal feePaid", async () => {
    const m = await aMember("reg@example.org");
    const [sub] = await db.insert(schema.accreditationSubmissions).values({ feeAmountPennies: 5500, memberId: m.id, year: 2027 }).returning();
    const c = await aContribution({ memberId: m.id, type: "registration_fee", amountPennies: 5500, metadata: { submissionId: sub!.id } });

    await applySettlement({ kind: "settle_contribution", contributionId: c.id, paymentIntentId: "pi_fee", invoiceId: null, customerEmail: null, customerName: null });

    const [after] = await db.select().from(schema.accreditationSubmissions).where(eq(schema.accreditationSubmissions.id, sub!.id));
    expect(after!.feePaid).toBe(true);
    expect(after!.feePaidAt).toBeTruthy();
  });

  it("materialises a guest purchase to a member once (attaches, idempotent on re-delivery)", async () => {
    const c = await aContribution({ memberId: null, type: "article_purchase" });

    await applySettlement({ kind: "settle_contribution", contributionId: c.id, paymentIntentId: "pi_g", invoiceId: null, customerEmail: "guest@example.org", customerName: "A Guest" });
    const [c1] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, c.id));
    expect(c1!.status).toBe("succeeded");
    expect(c1!.memberId).toBeTruthy(); // attached to a freshly-created member

    const members1 = await db.select().from(schema.members).where(eq(schema.members.email, "guest@example.org"));
    expect(members1).toHaveLength(1);

    // Re-deliver: no second member, no re-attach churn.
    await applySettlement({ kind: "settle_contribution", contributionId: c.id, paymentIntentId: "pi_g", invoiceId: null, customerEmail: "guest@example.org", customerName: "A Guest" });
    const members2 = await db.select().from(schema.members).where(eq(schema.members.email, "guest@example.org"));
    expect(members2).toHaveLength(1);
  });

  it("a guest journal purchase is invited to set a password; a guest donation is linked and left alone", async () => {
    // A member with an unused welcome link, who gives signed out with the same
    // address. The gift is linked to them, and their link must survive: issuing
    // a set-password token deletes every outstanding token the person holds.
    const m = await aMember("giver@example.org");
    await db.insert(schema.passwordResetTokens).values({ id: "welcome-token-hash", memberId: m.id, purpose: "welcome", expiresAt: new Date(Date.now() + 86_400_000) });
    const gift = await aContribution({ memberId: null, type: "donation" });

    await applySettlement({ kind: "settle_contribution", contributionId: gift.id, paymentIntentId: "pi_d", invoiceId: null, customerEmail: "giver@example.org", customerName: "A Giver" });

    const [after] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, gift.id));
    expect(after!.memberId).toBe(m.id);
    const tokens = await db.select().from(schema.passwordResetTokens).where(eq(schema.passwordResetTokens.memberId, m.id));
    expect(tokens.map((t) => t.purpose)).toEqual(["welcome"]);

    // The journal purchase still gets its set-password link, kept once its email has left.
    emailLeaves = true;
    onTestFinished(() => void (emailLeaves = false));
    const article = await aContribution({ memberId: null, type: "article_purchase" });
    await applySettlement({ kind: "settle_contribution", contributionId: article.id, paymentIntentId: "pi_a", invoiceId: null, customerEmail: "reader@example.org", customerName: "A Reader" });
    const [reader] = await db.select().from(schema.members).where(eq(schema.members.email, "reader@example.org"));
    const readerTokens = await db.select().from(schema.passwordResetTokens).where(eq(schema.passwordResetTokens.memberId, reader!.id));
    expect(readerTokens.map((t) => t.purpose)).toEqual(["set-password"]);
  });

  it("recovers an interrupted guest settlement: a retry links the account even though the flip already happened", async () => {
    // Simulate a partial first delivery — the status flip committed, but the
    // account linkage failed before it ran, so the row is succeeded yet unlinked.
    // Linkage gated on "did this delivery flip it" would block recovery for
    // good; the retry must complete it.
    const c = await aContribution({ memberId: null, type: "article_purchase", status: "succeeded", stripePaymentIntentId: "pi_r" });

    const res = await applySettlement({ kind: "settle_contribution", contributionId: c.id, paymentIntentId: "pi_r", invoiceId: null, customerEmail: "stuck@example.org", customerName: "Stuck Buyer" });
    expect(res.changed).toBe(0); // nothing flipped this time — it was already succeeded

    const [after] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, c.id));
    expect(after!.memberId).toBeTruthy(); // …but the account is now linked
    const linkedMembers = await db.select().from(schema.members).where(eq(schema.members.email, "stuck@example.org"));
    expect(linkedMembers).toHaveLength(1);
    expect(after!.memberId).toBe(linkedMembers[0]!.id);
  });

  it("activates a membership from a subscription checkout and stores the Stripe customer", async () => {
    const m = await aMember("sub@example.org");
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" }).returning();

    await applySettlement({ kind: "activate_membership", subscriptionId: "sub_1", customerId: "cus_1", memberId: m.id, tierId: tier!.id, rejoinMemberId: null, rejoinMarketingOptIn: false });

    const ms = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m.id));
    expect(ms).toHaveLength(1);
    expect(ms[0]!.status).toBe("active");
    expect(ms[0]!.stripeSubscriptionId).toBe("sub_1");
    const [mm] = await db.select().from(schema.members).where(eq(schema.members.id, m.id));
    expect(mm!.stripeCustomerId).toBe("cus_1");
  });

  it("renews then cancels a membership by subscription id", async () => {
    const m = await aMember("renew@example.org");
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" }).returning();
    await db.insert(schema.memberships).values({ memberId: m.id, tierId: tier!.id, status: "pending", stripeSubscriptionId: "sub_2" });

    const periodEnd = new Date("2027-06-01T00:00:00Z");
    await applySettlement({ kind: "renew_membership", subscriptionId: "sub_2", currentPeriodEnd: periodEnd, invoiceId: "in_1", billingReason: "subscription_cycle", amountPaidPennies: 5000 });
    let [ms] = await db.select().from(schema.memberships).where(eq(schema.memberships.stripeSubscriptionId, "sub_2"));
    expect(ms!.status).toBe("active");
    expect(ms!.currentPeriodEnd?.toISOString()).toBe(periodEnd.toISOString());
    // The money is in the ledger too. Stripe is dormant here, so nobody was asked
    // for the payment intent (membership-payment-ledger.integration.test.ts).
    const paid = await db.select().from(schema.contributions).where(eq(schema.contributions.memberId, m.id));
    expect(paid).toHaveLength(1);
    expect(paid[0]).toMatchObject({ type: "subscription", amountPennies: 5000, status: "succeeded", stripeInvoiceId: "in_1", stripePaymentIntentId: null });

    await applySettlement({ kind: "cancel_membership", subscriptionId: "sub_2", cancelAt: periodEnd });
    [ms] = await db.select().from(schema.memberships).where(eq(schema.memberships.stripeSubscriptionId, "sub_2"));
    expect(ms!.status).toBe("cancelled");
  });

  // 🛑 THE RENEWAL DATE ONLY MOVES FORWARD. An earlier period's invoice can be
  // paid after a later one (an open invoice settled once the subscription has
  // moved on); its period end is the earlier one, and writing it would hand the
  // lapse sweep somebody who has paid.
  describe("the renewal date a payment leaves", () => {
    const thisYear = new Date("2026-06-01T00:00:00Z");
    const nextYear = new Date("2027-06-01T00:00:00Z");

    async function anActiveMembership(email: string, subscriptionId: string, currentPeriodEnd: Date) {
      const m = await aMember(email);
      const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" }).returning();
      await db.insert(schema.memberships).values({ memberId: m.id, tierId: tier!.id, status: "active", stripeSubscriptionId: subscriptionId, currentPeriodEnd });
      return m;
    }
    const membershipOn = async (subscriptionId: string) =>
      (await db.select().from(schema.memberships).where(eq(schema.memberships.stripeSubscriptionId, subscriptionId)))[0]!;

    it("advances on a normal renewal", async () => {
      await anActiveMembership("advance@example.org", "sub_advance", thisYear);
      await applySettlement({ kind: "renew_membership", subscriptionId: "sub_advance", currentPeriodEnd: nextYear, invoiceId: "in_advance", billingReason: "subscription_cycle", amountPaidPennies: 5000 });
      expect((await membershipOn("sub_advance")).currentPeriodEnd?.toISOString()).toBe(nextYear.toISOString());
    });

    it("stays at the later end when an earlier period's invoice is paid after it, and the lapse sweep leaves the member alone", async () => {
      const m = await anActiveMembership("late-invoice@example.org", "sub_late", thisYear);
      await applySettlement({ kind: "renew_membership", subscriptionId: "sub_late", currentPeriodEnd: nextYear, invoiceId: "in_newer", billingReason: "subscription_cycle", amountPaidPennies: 5000 });
      await applySettlement({ kind: "renew_membership", subscriptionId: "sub_late", currentPeriodEnd: thisYear, invoiceId: "in_older", billingReason: "subscription_cycle", amountPaidPennies: 5000 });

      const ms = await membershipOn("sub_late");
      expect(ms.status).toBe("active");
      expect(ms.currentPeriodEnd?.toISOString()).toBe(nextYear.toISOString());
      // Both payments are in the ledger: the date is guarded, never the money.
      const paid = await db.select().from(schema.contributions).where(eq(schema.contributions.memberId, m.id));
      expect(paid.map((c) => c.stripeInvoiceId).sort()).toEqual(["in_newer", "in_older"]);

      // Eleven weeks past the earlier end: past its grace, well inside the later one.
      const { runLapseMemberships } = await import("../../src/services/lapse-memberships.js");
      const report = await runLapseMemberships({ now: new Date("2026-08-17T12:00:00Z"), graceDaysOverride: 30, force: true });
      expect(report.lapsed).toBe(0);
      expect((await membershipOn("sub_late")).status).toBe("active");
    });

    it("keeps a membership set to end as ending when a late invoice is paid, and its end date when the subscription goes", async () => {
      // Auto-renewal turned off: Stripe holds a cancel at the end of the period paid for.
      await anActiveMembership("ending@example.org", "sub_ending", nextYear);
      await db.update(schema.memberships).set({ status: "cancelled", cancelAt: nextYear }).where(eq(schema.memberships.stripeSubscriptionId, "sub_ending"));
      // An earlier invoice, retried, is paid.
      await applySettlement({ kind: "renew_membership", subscriptionId: "sub_ending", currentPeriodEnd: nextYear, invoiceId: "in_retried", billingReason: "subscription_cycle", amountPaidPennies: 5000 });
      expect((await membershipOn("sub_ending")).status, "still ending, not live").toBe("cancelled");
      expect((await membershipOn("sub_ending")).cancelAt?.toISOString()).toBe(nextYear.toISOString());

      // At the period end Stripe deletes it, carrying the day they asked.
      await applySettlement({ kind: "cancel_membership", subscriptionId: "sub_ending", cancelAt: new Date("2026-10-01T00:00:00Z") });
      expect((await membershipOn("sub_ending")).cancelAt?.toISOString(), "ends when they paid to, not the day they asked").toBe(nextYear.toISOString());
    });

    it("re-activates a cancelled membership whose end the payment has passed", async () => {
      await anActiveMembership("passed@example.org", "sub_passed", thisYear);
      await db.update(schema.memberships).set({ status: "cancelled", cancelAt: thisYear }).where(eq(schema.memberships.stripeSubscriptionId, "sub_passed"));
      await applySettlement({ kind: "renew_membership", subscriptionId: "sub_passed", currentPeriodEnd: nextYear, invoiceId: "in_passed", billingReason: "subscription_cycle", amountPaidPennies: 5000 });
      const ms = await membershipOn("sub_passed");
      expect(ms.status).toBe("active");
      expect(ms.cancelAt).toBeNull();
    });
  });

  // 🛑 THE CARD-EXPIRING EMAIL IS ONLY AS TRUE AS THIS BRANCH. It reads
  // `card_exp_month` / `card_exp_year`, and the two `payment_method.*` events are
  // the only thing that refreshes them between renewals — a portal card change,
  // or the networks reissuing the card. `record_card` makes no Stripe call, so
  // the whole of it is exercised here.
  describe("record_card — the card on file changing", () => {
    async function aMemberWithACard(email: string, customerId: string | null) {
      const m = await aMember(email);
      if (customerId) await db.update(schema.members).set({ stripeCustomerId: customerId }).where(eq(schema.members.id, m.id));
      const [tier] = await db.insert(schema.membershipTiers).values({ slug: `t-${email}`, name: "UK member", pricePennies: 5000, billingInterval: "year" }).returning();
      await db.insert(schema.memberships).values({
        memberId: m.id,
        tierId: tier!.id,
        status: "active",
        renewalType: "auto",
        stripeSubscriptionId: `sub-${email}`,
        currentPeriodEnd: new Date("2028-01-01T00:00:00Z"),
        cardBrand: "visa",
        cardLast4: "4242",
        cardExpMonth: 10,
        cardExpYear: 2027,
      });
      return m;
    }

    it("writes the new brand, last four AND expiry onto the membership", async () => {
      const m = await aMemberWithACard("portal@example.org", "cus_portal");
      const res = await applySettlement({ kind: "record_card", customerId: "cus_portal", brand: "mastercard", last4: "5555", expMonth: 9, expYear: 2030 });
      expect(res.changed).toBe(1);
      const [ms] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m.id));
      expect(ms!.cardBrand).toBe("mastercard");
      expect(ms!.cardLast4).toBe("5555");
      // The half that is the whole reason for the branch: without it the reminder
      // goes on counting down to October 2027 for a card that now dies in
      // September 2030.
      expect(ms!.cardExpMonth).toBe(9);
      expect(ms!.cardExpYear).toBe(2030);
    });

    it("does nothing at all for a customer Harbour has not stamped on anybody", async () => {
      // The ORDINARY case, not an error: `createCardSetupCheckout` mints a fresh
      // Stripe Customer per attempt, so the first card a migrated member saves
      // attaches to a customer that is not on their row yet — and the loser of a
      // two-tab race never becomes one. `start_autorenewal` writes that card.
      const m = await aMemberWithACard("unknown@example.org", null);
      const res = await applySettlement({ kind: "record_card", customerId: "cus_nobody", brand: "mastercard", last4: "5555", expMonth: 9, expYear: 2030 });
      expect(res.changed).toBe(0);
      const [ms] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m.id));
      expect(ms!.cardLast4, "the card on file is untouched").toBe("4242");
      expect(ms!.cardExpYear).toBe(2027);
    });
  });

  describe("🛑 the payment must match what was owed", () => {
    const paid = (c: { id: string }, pennies: number | null, currency: string | null = "gbp") =>
      ({ kind: "settle_contribution", contributionId: c.id, paymentIntentId: "pi_x", invoiceId: null, customerEmail: null, customerName: null, amountTotalPennies: pennies, currency }) as const;
    const mismatches = () => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "payment.amount_mismatch"));

    it("settles a row paid in full, whatever amount the payer typed for a donation", async () => {
      const m = await aMember();
      const c = await aContribution({ memberId: m.id, type: "donation", amountPennies: 1337 });
      expect((await applySettlement(paid(c, 1337))).changed).toBe(1);
      expect(await mismatches()).toHaveLength(0);
    });

    it("refuses a smaller payment: the row stays pending and the office is told", async () => {
      const m = await aMember();
      const c = await aContribution({ memberId: m.id, type: "event_ticket", amountPennies: 9000 });
      expect((await applySettlement(paid(c, 100))).changed).toBe(0);
      const [after] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, c.id));
      expect(after!.status).toBe("pending");
      expect(after!.stripePaymentIntentId).toBeNull();
      const [entry] = await mismatches();
      expect(entry!.subjectId).toBe(m.id);
      expect(entry!.detail).toMatchObject({ effect: "settle_contribution", expectedPennies: 9000, paidPennies: 100, contributionId: c.id });
    });

    it("refuses another currency, and a Session that reported no amount", async () => {
      const c = await aContribution({ type: "donation", amountPennies: 5000 });
      expect((await applySettlement(paid(c, 5000, "usd"))).changed).toBe(0);
      expect((await applySettlement({ ...paid(c, null, null), paymentIntentId: "pi_none" })).changed).toBe(0);
      expect(await mismatches()).toHaveLength(2);
    });

    it("files the refusal ONCE per payment, however many times it is seen", async () => {
      const c = await aContribution({ type: "event_ticket", amountPennies: 9000 });
      for (let i = 0; i < 3; i++) await applySettlement(paid(c, 100));
      expect(await mismatches()).toHaveLength(1);
      // Another payment for the same row is another entry.
      await applySettlement({ ...paid(c, 100), paymentIntentId: "pi_other" });
      expect(await mismatches()).toHaveLength(2);
    });

    it("files ONCE when the webhook and the return page refuse the same payment at the same moment", async () => {
      const c = await aContribution({ type: "event_ticket", amountPennies: 9000 });
      await Promise.all([applySettlement(paid(c, 100)), applySettlement(paid(c, 100)), applySettlement(paid(c, 100))]);
      expect(await mismatches()).toHaveLength(1);
    });

    it("a paid combined booking whose companion row was released before settlement is refused, and nothing settles", async () => {
      const ticket = await aContribution({ type: "event_ticket", amountPennies: 4000 });
      const gift = await aContribution({ type: "donation", amountPennies: 1000 });
      await db.delete(schema.contributions).where(eq(schema.contributions.id, gift.id));
      expect((await applySettlement({ ...paid(ticket, 5000), alsoContributionIds: [gift.id] })).refused).toBe("amount_mismatch");
      const [row] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, ticket.id));
      expect(row!.status).toBe("pending");
    });

    it("compares a combined booking with the SUM of its rows, and settles none on a mismatch", async () => {
      const ticket = await aContribution({ type: "event_ticket", amountPennies: 4000 });
      const gift = await aContribution({ type: "donation", amountPennies: 1000 });
      const both = { ...paid(ticket, 4000), alsoContributionIds: [gift.id] };
      expect((await applySettlement(both)).changed).toBe(0);
      expect((await applySettlement({ ...both, amountTotalPennies: 5000 })).changed).toBe(1);
      const rows = await db.select().from(schema.contributions);
      expect(rows.every((r) => r.status === "succeeded")).toBe(true);
    });

    it("refuses a membership Session that charged less than the tier, and leaves the member without one", async () => {
      const m = await aMember("cheap@example.org");
      const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" }).returning();
      const s = { kind: "activate_membership", subscriptionId: "sub_cheap", customerId: "cus_c", memberId: m.id, tierId: tier!.id, rejoinMemberId: null, rejoinMarketingOptIn: false, amountTotalPennies: 100, currency: "gbp" } as const;
      expect((await applySettlement(s)).changed).toBe(0);
      expect(await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m.id))).toHaveLength(0);
      expect((await mismatches())[0]!.detail).toMatchObject({ effect: "activate_membership", expectedPennies: 5000, paidPennies: 100, tierId: tier!.id });
      expect((await applySettlement({ ...s, amountTotalPennies: 5000 })).changed).toBe(1);
    });
  });
});
