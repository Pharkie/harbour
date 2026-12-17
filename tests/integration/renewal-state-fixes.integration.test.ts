import { eq } from "drizzle-orm";
import type Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * Three ways a membership's state could drift from what was paid or chosen:
 * auto-renewal turned off while a renewal is failing, Stripe's subscription
 * events arriving out of order, and a student's re-price that Stripe refused.
 *
 * 🛑 NOTHING HERE REACHES STRIPE. The SDK is faked, and its `subscriptions`
 * namespace refuses everything: the cancel and resume settlements make no call,
 * and the student's re-price must meet a refusal.
 */
vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: class extends Error {} };
    subscriptions = {
      retrieve: async () => {
        throw new Error("Stripe is unavailable");
      },
      update: async () => {
        throw new Error("Stripe is unavailable");
      },
    };
  }
  return { default: FakeStripe };
});

vi.mock("../../src/services/stripe-settlement-emails.js", () => ({
  sendMembershipRenewalReceipt: vi.fn(),
  sendCardUpdateReminder: vi.fn(),
}));

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("membership state against Stripe's subscription events (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let membership: typeof import("../../src/services/membership.js");
  let isPaidThrough: typeof import("../../src/lib/member-status.js")["isPaidThrough"];

  const DAY = 86_400_000;
  /** The renewal that failed: the end of the year last paid for. */
  // Whole seconds, as Stripe sends them.
  const PAID_TO = new Date(Math.floor((Date.now() - 5 * DAY) / 1000) * 1000);
  /** Where Stripe moved its period when it billed that renewal, paid or not. */
  const STRIPE_PERIOD_END = new Date(PAID_TO.getTime() + 365 * DAY);
  const seconds = (d: Date) => Math.floor(d.getTime() / 1000);

  beforeAll(async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    stripe = await import("../../src/services/stripe.js");
    membership = await import("../../src/services/membership.js");
    ({ isPaidThrough } = await import("../../src/lib/member-status.js"));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });
  beforeEach(async () => resetDb());

  async function anAutoRenewer(sub: string, currentPeriodEnd: Date, values: Partial<typeof schema.memberships.$inferInsert> = {}) {
    const [m] = await db.insert(schema.members).values({ email: `${sub}@example.org`, firstName: "Ren", lastName: "Ewer" }).returning();
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: `uk-${sub}`, name: "UK member", pricePennies: 5000, billingInterval: "year" }).returning();
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active", renewalType: "auto", stripeSubscriptionId: sub, currentPeriodEnd, ...values });
    return m!.id;
  }
  const row = async (sub: string) => (await db.select().from(schema.memberships).where(eq(schema.memberships.stripeSubscriptionId, sub)))[0]!;

  /** A subscription event as Stripe sends it, at `created`. */
  const subscriptionEvent = (type: "customer.subscription.updated" | "customer.subscription.deleted", created: Date, object: Record<string, unknown>) =>
    stripe.planSettlement({ type, created: seconds(created), data: { object } } as unknown as Stripe.Event);
  const updated = (sub: string, created: Date, over: { cancelAtPeriodEnd: boolean; status: string }) =>
    subscriptionEvent("customer.subscription.updated", created, {
      id: sub,
      cancel_at_period_end: over.cancelAtPeriodEnd,
      status: over.status,
      items: { data: [{ current_period_end: seconds(STRIPE_PERIOD_END) }] },
    });

  describe("when Stripe stops retrying", () => {
    const deleted = (reason = "payment_failed") => subscriptionEvent("customer.subscription.deleted", new Date(), {
      id: "sub_ended", status: "canceled", canceled_at: seconds(new Date()), cancellation_details: { reason },
    });
    const invoice = (end: Date, billingReason = "subscription_cycle") => stripe.planSettlement({
      type: "invoice.payment_succeeded",
      data: { object: {
        id: "in_" + seconds(end), billing_reason: billingReason, amount_paid: 5000,
        parent: { subscription_details: { subscription: "sub_ended" } },
        lines: { data: [{ period: { end: seconds(end) } }] },
      } },
    } as unknown as Stripe.Event);

    it.each(["pending", "active"] as const)("keeps ordinary cancellation for a %s membership", async (status) => {
      await anAutoRenewer("sub_ended", PAID_TO, { status });
      await stripe.applySettlement(deleted(status === "pending" ? "payment_failed" : "cancellation_requested"));
      expect((await row("sub_ended")).status).toBe("cancelled");
    });

    it("does not revive an explicit cancellation when the retries later run out", async () => {
      await anAutoRenewer("sub_ended", PAID_TO, { status: "cancelled", cancelAt: PAID_TO });
      await stripe.applySettlement(deleted());
      expect(await row("sub_ended")).toMatchObject({ status: "cancelled", cancelAt: PAID_TO });
    });

    it("clears confirmation prompts and ignores delayed failures on an ended mandate", async () => {
      const id = await anAutoRenewer("sub_ended", PAID_TO, { paymentActionRequiredAt: PAID_TO, paymentActionInvoiceId: "in_stalled", paymentActionUrl: "https://example.org/confirm" });
      await stripe.applySettlement(deleted());
      expect((await stripe.applySettlement({ kind: "payment_failed", subscriptionId: "sub_ended" })).changed).toBe(0);
      const [ms] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, id));
      expect(ms).toMatchObject({ paymentFailedAt: null, paymentActionRequiredAt: null, paymentActionInvoiceId: null, paymentActionUrl: null });
    });

    it.each([true, false])("credits a renewal once without reviving collection (invoice first: %s)", async (invoiceFirst) => {
      const id = await anAutoRenewer("sub_ended", PAID_TO);
      const read = async () => (await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, id)))[0]!;
      const paid = invoice(STRIPE_PERIOD_END);
      if (invoiceFirst) await stripe.applySettlement(paid);
      await stripe.applySettlement(deleted());
      if (!invoiceFirst) await stripe.applySettlement(paid);
      expect((await stripe.applySettlement(paid)).changed).toBe(0);
      expect(await read()).toMatchObject({
        status: "active", currentPeriodEnd: STRIPE_PERIOD_END, renewalType: "manual", stripeSubscriptionId: null,
      });
      expect(await db.select().from(schema.contributions).where(eq(schema.contributions.memberId, id))).toHaveLength(1);
    });

    it("leaves a lapsed member lapsed on old invoices but credits a genuinely later renewal", async () => {
      const id = await anAutoRenewer("sub_ended", PAID_TO, { status: "lapsed" });
      await stripe.applySettlement(deleted());
      expect((await stripe.applySettlement(invoice(PAID_TO))).changed).toBe(0);
      expect((await stripe.applySettlement(invoice(PAID_TO, "subscription_create"))).changed).toBe(0);
      expect((await stripe.applySettlement(invoice(STRIPE_PERIOD_END))).changed).toBe(1);
      const [ms] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, id));
      expect(ms).toMatchObject({ status: "active", stripeSubscriptionId: null, currentPeriodEnd: STRIPE_PERIOD_END });
    });
  });

  describe("auto-renewal turned off while the renewal is failing", () => {
    it("🛑 ends the membership at the date paid to, not at the end of Stripe's unpaid year", async () => {
      await anAutoRenewer("sub_failing", PAID_TO, { paymentFailedAt: new Date(PAID_TO.getTime() + DAY) });
      // The office turns auto-renewal off (a bereavement); Stripe echoes it on
      // a subscription that is past due, carrying its advanced period.
      await stripe.applySettlement(updated("sub_failing", new Date(), { cancelAtPeriodEnd: true, status: "past_due" }));
      const ms = await row("sub_failing");
      expect(ms.status).toBe("cancelled");
      expect(ms.cancelAt?.toISOString(), "the end is the date paid to").toBe(PAID_TO.toISOString());
      expect(isPaidThrough(ms), "no unpaid year as a member").toBe(false);
    });

    it("keeps Stripe's period end when the subscription is collecting", async () => {
      const paidTo = new Date(Date.now() + 100 * DAY);
      await anAutoRenewer("sub_paid", paidTo);
      await stripe.applySettlement(updated("sub_paid", new Date(), { cancelAtPeriodEnd: true, status: "active" }));
      expect((await row("sub_paid")).cancelAt?.toISOString()).toBe(STRIPE_PERIOD_END.toISOString());
    });

    it("brings an end date written from the unpaid year down to the date paid to when Stripe ends the subscription", async () => {
      // A row written before the cap: cancelled, with Stripe's unpaid year.
      await anAutoRenewer("sub_old", PAID_TO, { status: "cancelled", cancelAt: STRIPE_PERIOD_END });
      await stripe.applySettlement(subscriptionEvent("customer.subscription.deleted", new Date(), { id: "sub_old", canceled_at: seconds(new Date()), status: "canceled" }));
      const ms = await row("sub_old");
      expect(ms.cancelAt?.toISOString()).toBe(PAID_TO.toISOString());
      expect(isPaidThrough(ms)).toBe(false);
    });
  });

  describe("subscription events delivered out of order", () => {
    const paidTo = new Date(Date.now() + 120 * DAY);

    it("🛑 a late delivery of an older update does not turn auto-renewal back on", async () => {
      await anAutoRenewer("sub_order", paidTo);
      const morning = new Date(Date.now() - 3 * 3600_000);
      const noon = new Date(Date.now() - 3600_000);
      // The member turns auto-renewal off at noon; Stripe's echo lands.
      await stripe.applySettlement(updated("sub_order", noon, { cancelAtPeriodEnd: true, status: "active" }));
      expect((await row("sub_order")).status).toBe("cancelled");
      // A routine update from the morning, whose first delivery failed, is redelivered.
      const late = await stripe.applySettlement(updated("sub_order", morning, { cancelAtPeriodEnd: false, status: "active" }));
      expect(late.changed).toBe(0);
      const ms = await row("sub_order");
      expect(ms.status, "still ending, as the member chose").toBe("cancelled");
      expect(ms.cancelAt?.toISOString()).toBe(STRIPE_PERIOD_END.toISOString());
    });

    it("a late cancel does not end a membership the member has since turned back on", async () => {
      await anAutoRenewer("sub_back_on", paidTo);
      const off = new Date(Date.now() - 2 * 3600_000);
      const on = new Date(Date.now() - 3600_000);
      await stripe.applySettlement(updated("sub_back_on", on, { cancelAtPeriodEnd: false, status: "active" }));
      await stripe.applySettlement(updated("sub_back_on", off, { cancelAtPeriodEnd: true, status: "active" }));
      const ms = await row("sub_back_on");
      expect(ms.status).toBe("active");
      expect(ms.cancelAt).toBeNull();
    });

    it("applies events in order, and a redelivery of the latest, as before", async () => {
      await anAutoRenewer("sub_in_order", paidTo);
      const first = new Date(Date.now() - 2 * 3600_000);
      const second = new Date(Date.now() - 3600_000);
      await stripe.applySettlement(updated("sub_in_order", first, { cancelAtPeriodEnd: true, status: "active" }));
      await stripe.applySettlement(updated("sub_in_order", second, { cancelAtPeriodEnd: false, status: "active" }));
      expect((await row("sub_in_order")).status).toBe("active");
      const again = await stripe.applySettlement(updated("sub_in_order", second, { cancelAtPeriodEnd: false, status: "active" }));
      expect(again.changed).toBe(1);
      expect((await row("sub_in_order")).cancelAt).toBeNull();
    });
  });

  describe("a student's finished-training move that Stripe refuses to re-price", () => {
    it("🛑 puts it on the record for the office, not only in a log", async () => {
      const NOW = new Date("2027-02-09T00:00:00Z");
      await db.insert(schema.membershipTiers).values([
        { slug: "student", name: "Student member", pricePennies: 3500, billingInterval: "year", asksStillTraining: true, stripePriceId: "price_student" },
        { slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk" },
      ]);
      const [student] = await db.select().from(schema.membershipTiers).where(eq(schema.membershipTiers.slug, "student"));
      const [m] = await db.insert(schema.members).values({ email: "stu@example.org", firstName: "Stu", lastName: "Dent" }).returning();
      await db.insert(schema.memberships).values({
        memberId: m!.id,
        tierId: student!.id,
        status: "active",
        stripeSubscriptionId: "sub_student",
        currentPeriodEnd: new Date("2027-03-01T00:00:00Z"),
      });
      const actor = { id: m!.id, role: "member" as const };
      await membership.answerStudentCheck(actor, { stillTraining: false, nextTierSlug: "uk-member", now: NOW });

      const res = await membership.applyStudentTierMove(actor, NOW);
      expect(res.moved, "the tier moves whatever Stripe says").toBe(true);
      const entries = await db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, m!.id));
      const refused = entries.filter((e) => e.action === "membership.tier_price_not_moved");
      expect(refused).toHaveLength(1);
      expect(refused[0]!.detail).toMatchObject({ from: "Student member", to: "UK member", subscription: "sub_student" });
    });
  });
});
