import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

// A refund note staff settle by hand, and the wider nightly read for a missed
// event. Only Stripe and SES are faked.

vi.mock("../../src/services/email.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/email.js")>()),
  sendEmail: async () => ({ ok: true, id: "ses_1" }),
}));

type Fake = { id: string; amount: number; status: string; payment_intent: string; currency: string; metadata: Record<string, string> };
/** The refunds Stripe holds. Every method here only reads. */
let listed: Fake[] = [];
vi.mock("../../src/services/stripe-client.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/stripe-client.js")>()),
  isStripeConfigured: () => true,
  getStripe: () => ({
    paymentIntents: {
      retrieve: async (id: string) => ({ latest_charge: { amount_refunded: listed.filter((f) => f.payment_intent === id && f.status === "succeeded").reduce((a, f) => a + f.amount, 0) } }),
    },
    refunds: {
      list: async (params: { payment_intent?: string }) => ({ data: listed.filter((f) => !params.payment_intent || f.payment_intent === params.payment_intent), has_more: false }),
    },
  }),
}));

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("a refund settled by hand, and the wider read (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let settle: typeof import("../../src/services/refund-settle.js").markRefundSettled;
  let sweep: typeof import("../../src/services/refund-sweep.js").sweepRecentRefunds;
  let stripe: typeof import("../../src/services/stripe.js");
  let giftAid: typeof import("../../src/services/gift-aid.js");
  let treasurer: { id: string; role: "treasurer"; roles: ["treasurer"] };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    settle = (await import("../../src/services/refund-settle.js")).markRefundSettled;
    sweep = (await import("../../src/services/refund-sweep.js")).sweepRecentRefunds;
    stripe = await import("../../src/services/stripe.js");
    giftAid = await import("../../src/services/gift-aid.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    listed = [];
    const [t] = await db.insert(schema.members).values({ email: "tobias.grant@example.org", firstName: "Tobias", lastName: "Grant" }).returning({ id: schema.members.id });
    await grantRoles(t!.id, ["treasurer"]);
    treasurer = { id: t!.id, role: "treasurer", roles: ["treasurer"] };
  });

  const paid = async (over: Partial<typeof schema.contributions.$inferInsert> = {}) =>
    (await db.insert(schema.contributions).values({ type: "donation", amountPennies: 9000, status: "succeeded", stripePaymentIntentId: "pi_1", ...over }).returning())[0]!.id;
  const row = async (id: string) => (await db.select().from(schema.contributions).where(eq(schema.contributions.id, id)))[0]!;
  const refund = (status: string, amount = 9000, id = "re_1", metadata: Record<string, string> = {}): Fake => ({ id, amount, status, payment_intent: "pi_1", currency: "gbp", metadata });
  const owedNote = "Refund FAILED — needs manual attention in Stripe. No.";
  const actions = async () => (await db.select({ action: schema.auditLog.action }).from(schema.auditLog)).map((a) => a.action);
  /** A gift declared, to read what Gift Aid makes of its payment. */
  const declare = (contributionId: string) =>
    db.insert(schema.giftAidDeclarations).values({ contributionId, declarantName: "Mary Hart", declarantAddress: "1 High St" });
  const unclaimed = async () => (await giftAid.giftAidTotals(treasurer)).unclaimedPennies;

  it("refunded another way: counted as returned, off Gift Aid, and no later read raises it again", async () => {
    const id = await paid({ amountPennies: 9000, refundNote: owedNote, metadata: { refundOwed: 3000, refundFailed: { re_1: "" }, refundReleased: 1 } });
    await declare(id);
    listed = [refund("failed", 3000)];
    expect(await unclaimed()).toBe(0); // owed: not to be claimed yet

    await settle(treasurer, id, { outcome: "refunded", reason: "Bank transfer" });
    expect(await row(id)).toMatchObject({ status: "succeeded", refundAmountPennies: 3000, refundNote: null, metadata: { refundElsewhere: 3000, refundSettledByHand: { outcome: "refunded", reason: "Bank transfer", pennies: 3000 } } });
    expect(await unclaimed()).toBe(6000);
    expect(await actions()).toContain("payment.refund_settled");

    await sweep();
    expect(await row(id)).toMatchObject({ refundAmountPennies: 3000, refundNote: null });

    // A refund then made in Stripe is new money, on top of the bank transfer.
    listed.push(refund("succeeded", 2000, "re_2"));
    await sweep();
    await sweep();
    expect(await row(id)).toMatchObject({ refundAmountPennies: 5000, refundNote: null });
  });

  it("one place of an office-recorded booking owes, and settles, that place alone", async () => {
    const id = await paid({ type: "event_ticket", source: "manual", stripePaymentIntentId: null });
    await stripe.refundContribution(id, { amountPennies: 3000 });
    await settle(treasurer, id, { outcome: "refunded", reason: "Cash" });
    expect(await row(id)).toMatchObject({ status: "succeeded", refundAmountPennies: 3000, refundNote: null });
  });

  it("none due: a refund cancelled in Stripe and never heard of stays settled, and the gift is claimable", async () => {
    const id = await paid({ refundNote: owedNote });
    await declare(id);
    listed = [refund("canceled")];
    await settle(treasurer, id, { outcome: "not_due", reason: "Cancelled on purpose" });
    await sweep();
    await stripe.applySettlement({ kind: "record_refund_outcome", outcome: "failed", paymentIntentId: "pi_1", refundId: "re_1", amountPennies: 9000, contributionId: null, claimId: null, reason: null });
    expect(await row(id)).toMatchObject({ status: "succeeded", refundAmountPennies: null, refundNote: null });
    expect(await unclaimed()).toBe(9000);
  });

  it("only the money role, signed in, with a reason, and not while Stripe is still at it", async () => {
    const id = await paid({ refundNote: owedNote });
    const given = { outcome: "not_due", reason: "x" };
    await expect(settle({ id: treasurer.id, role: "member" as never, roles: [] }, id, given)).rejects.toThrow();
    await expect(settle({ ...treasurer, viaKey: { id: "k", name: "Claude", grants: {} as never } }, id, given)).rejects.toThrow();
    await expect(settle(treasurer, id, { outcome: "not_due", reason: " " })).rejects.toThrow("Give a reason.");
    listed = [refund("pending")];
    await expect(settle(treasurer, id, given)).rejects.toThrow("still processing");
    expect((await row(id)).refundNote).toBe(owedNote);
  });

  it("the wider read: a counted refund that failed is owed again, once", async () => {
    const id = await paid({ status: "refunded", refundAmountPennies: 9000, refundedAt: new Date() });
    listed = [refund("failed")];
    await sweep();
    await sweep();
    expect(await row(id)).toMatchObject({ status: "succeeded", refundAmountPennies: null, metadata: { refundOwed: 9000 } });
    expect((await row(id)).refundNote).toContain("Refund FAILED");
    expect((await actions()).filter((a) => a === "payment.refund_failed")).toHaveLength(1);
  });

  it("the wider read: one made and cancelled in Stripe, never counted, raises nothing", async () => {
    const id = await paid();
    listed = [refund("canceled")];
    await sweep();
    expect(await row(id)).toMatchObject({ status: "succeeded", refundNote: null, refundAmountPennies: null });
  });

  it("a refund Stripe never answered for is in Activity when it is confirmed", async () => {
    await paid({ type: "event_ticket", refundAmountPennies: 9000, refundNote: "Refund unconfirmed: Stripe did not answer. Check this payment in Stripe.", metadata: { refundUnconfirmed: { "0": 9000 }, refundUnanswered: 9000 } });
    listed = [refund("succeeded")];
    const event = { kind: "record_refund" as const, paymentIntentId: "pi_1", refundedPennies: 9000, refundId: null };
    await stripe.applySettlement(event);
    await stripe.applySettlement(event);
    expect((await actions()).filter((a) => a === "payment.refunded")).toHaveLength(1);
  });
});
