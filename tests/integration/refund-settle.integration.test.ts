import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, grantRoles, resetDb, testDbAvailable } from "./helpers.js";

// A refund note staff settle by hand, and the wider nightly read for a missed
// event. Only Stripe and SES are faked.

const sent: string[] = [];
vi.mock("../../src/services/email.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/email.js")>()),
  sendEmail: async (m: { text?: string }) => {
    sent.push(m.text ?? "");
    return { ok: true, id: "ses_1" };
  },
}));

type Fake = { id: string; amount: number; status: string; payment_intent: string; currency: string; metadata: Record<string, string>; created?: number };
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
  let change: typeof import("../../src/services/refund-settle.js").changeRefundSettled;
  let sweep: typeof import("../../src/services/refund-sweep.js").sweepRecentRefunds;
  let stripe: typeof import("../../src/services/stripe.js");
  let giftAid: typeof import("../../src/services/gift-aid.js");
  let treasurer: { id: string; role: "treasurer"; roles: ["treasurer"] };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    const svc = await import("../../src/services/refund-settle.js");
    change = svc.changeRefundSettled;
    // As the dialog does: it sends back the figure it showed.
    settle = async (actor, id, input) => {
      const seen = await (await import("../../src/services/donations.js")).getContribution(treasurer, id);
      const shown = seen?.refundOutstandingPennies;
      return svc.markRefundSettled(actor, id, { pennies: shown, ...(seen?.refundAmountEditable ? { amount: shown } : {}), ...input });
    };
    sweep = (await import("../../src/services/refund-sweep.js")).sweepRecentRefunds;
    stripe = await import("../../src/services/stripe.js");
    giftAid = await import("../../src/services/gift-aid.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    listed = [];
    sent.length = 0;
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

  it("the wider read: a new refund beside one of Harbour's that failed is in Activity", async () => {
    const id = await paid({ status: "refunded", refundAmountPennies: 9000, refundedAt: new Date() });
    // Harbour's own refund, which failed, and one then made in Stripe.
    listed = [refund("failed", 9000, "re_1", { harbour_contribution: id }), refund("succeeded", 3000, "re_2")];
    expect(await sweep()).toMatchObject({ failed: [id], made: [id] });
    expect(await row(id)).toMatchObject({ refundAmountPennies: 3000 });
    expect(await actions()).toContain("payment.refunded");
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

  const DAY = 86400_000;
  const aged = (days: number, f: Fake): Fake => ({ ...f, created: Math.floor((Date.now() - days * DAY) / 1000) });
  const payer = async () => (await db.insert(schema.members).values({ email: "mary.hart@example.org", firstName: "Mary", lastName: "Hart" }).returning({ id: schema.members.id }))[0]!.id;
  const UNCONFIRMED = "Refund unconfirmed: Stripe did not answer. Check this payment in Stripe.";

  it("the wider read: an old refund never heard of is recorded and in Activity, with no email", async () => {
    const id = await paid({ memberId: await payer(), type: "event_ticket" });
    listed = [aged(50, refund("succeeded"))];
    expect(await sweep(new Date(), { countOnly: true })).toMatchObject({ made: [id], notified: [] });
    expect((await row(id)).refundAmountPennies).toBeNull();
    expect(await sweep()).toMatchObject({ made: [id], notified: [] });
    expect(await row(id)).toMatchObject({ status: "refunded", refundAmountPennies: 9000 });
    expect(await actions()).toContain("payment.refunded");
    expect(sent).toHaveLength(0);
  });

  it("the wider read: a new one is emailed with the refund's own date", async () => {
    await paid({ memberId: await payer(), type: "event_ticket" });
    const made = aged(2, refund("succeeded"));
    listed = [made];
    await sweep();
    const { longDate } = await import("../../src/lib/format.js");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(longDate(new Date(made.created! * 1000)));
  });

  it("the wider read leaves a refund typed into WordPress alone", async () => {
    const id = await paid({ type: "event_ticket", status: "refunded", refundAmountPennies: 9000, refundedAt: new Date(), metadata: { wpOrderId: "1", wpItemId: "2" } });
    listed = [refund("failed")];
    expect(await sweep()).toMatchObject({ failed: [], left: [id] });
    expect(await row(id)).toMatchObject({ status: "refunded", refundAmountPennies: 9000, refundNote: null });
  });

  it("a wrong choice is changed, with both in Activity; a filed gift cannot go back to none due", async () => {
    const id = await paid({ refundNote: owedNote, metadata: { refundOwed: 9000 } });
    await declare(id);
    await settle(treasurer, id, { outcome: "not_due", reason: "Oops" });
    expect(await unclaimed()).toBe(9000);
    await change(treasurer, id, { outcome: "refunded", reason: "Bank transfer" });
    expect(await row(id)).toMatchObject({ status: "refunded", refundAmountPennies: 9000, metadata: { refundElsewhere: 9000, refundSettledByHand: { outcome: "refunded" } } });
    expect(await unclaimed()).toBe(0);
    await change(treasurer, id, { outcome: "not_due", reason: "No" });
    expect(await row(id)).toMatchObject({ status: "succeeded", refundAmountPennies: null, refundedAt: null });
    const last = (await db.select().from(schema.auditLog)).map((a) => a.detail as { was?: string }).filter((d) => d.was);
    expect(last).toHaveLength(2);
    await change(treasurer, id, { outcome: "refunded", reason: "Bank" });
    await filed(id);
    await expect(change(treasurer, id, { outcome: "not_due", reason: "No" })).rejects.toThrow("filed Gift Aid claim");
  });

  it("a figure that has moved since the dialog opened is refused and the new one given", async () => {
    const id = await paid({ refundNote: owedNote, metadata: { refundOwed: 3000 } });
    await expect(settle(treasurer, id, { outcome: "refunded", reason: "x", pennies: 9000 })).rejects.toThrow("The amount is now £30");
    expect((await row(id)).refundNote).toBe(owedNote);
  });

  it("a note with no figure takes the amount staff give, never more than is left", async () => {
    const id = await paid({ type: "event_ticket", refundNote: "Refund owed — Stripe was not configured when this was cancelled." });
    await expect(settle(treasurer, id, { outcome: "refunded", reason: "Cash", amount: 9001 })).rejects.toThrow("Enter an amount");
    await settle(treasurer, id, { outcome: "refunded", reason: "Cash for one place", amount: 4500 });
    expect(await row(id)).toMatchObject({ status: "succeeded", refundAmountPennies: 4500, refundNote: null });
  });

  it("Stripe's refund landing on money already settled another way is said, once", async () => {
    const id = await paid({ type: "event_ticket", refundAmountPennies: 9000, refundedAt: new Date(), refundNote: UNCONFIRMED, metadata: { refundUnconfirmed: { "0": 9000 }, refundUnanswered: 9000, refundClaimedAt: { "0": new Date(Date.now() - DAY).toISOString() } } });
    await settle(treasurer, id, { outcome: "refunded", reason: "Bank transfer" });
    listed = [refund("succeeded")];
    const event = { kind: "record_refund" as const, paymentIntentId: "pi_1", refundedPennies: 9000, refundId: "re_1" };
    await stripe.applySettlement(event);
    await stripe.applySettlement(event);
    expect((await row(id)).metadata).toMatchObject({ refundExcess: 9000 });
    expect((await actions()).filter((a) => a === "payment.refund_excess")).toHaveLength(1);
  });

  it("a claim just made is waited for, even after Stripe did not answer", async () => {
    const id = await paid({ refundAmountPennies: 9000, refundNote: UNCONFIRMED, metadata: { refundUnconfirmed: { "0": 9000 }, refundUnanswered: 9000, refundClaimedAt: { "0": new Date().toISOString() } } });
    await expect(settle(treasurer, id, { outcome: "not_due", reason: "x" })).rejects.toThrow("still processing");
  });

  it("the second of two settling at once is told who did", async () => {
    const id = await paid({ refundNote: owedNote, metadata: { refundOwed: 9000 } });
    const res = await Promise.allSettled([settle(treasurer, id, { outcome: "refunded", reason: "A" }), settle(treasurer, id, { outcome: "not_due", reason: "B" })]);
    expect(res.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(String((res.find((r) => r.status === "rejected") as PromiseRejectedResult).reason)).toContain("Already settled by Tobias Grant");
  });

  const filed = async (id: string) => {
    const [claim] = await db.insert(schema.giftAidClaims).values({ filedOn: "2026-01-01", coversUpTo: "2026-01-01", donationCount: 1, amountPennies: 9000 }).returning();
    await db.update(schema.giftAidDeclarations).set({ claimId: claim!.id }).where(eq(schema.giftAidDeclarations.contributionId, id));
  };

  it("a filed gift settled as none due by mistake can still be changed to refunded", async () => {
    const id = await paid({ refundNote: owedNote, metadata: { refundOwed: 9000 } });
    await declare(id);
    await settle(treasurer, id, { outcome: "not_due", reason: "Oops" });
    await filed(id);
    await change(treasurer, id, { outcome: "refunded", reason: "It did go back" });
    expect(await row(id)).toMatchObject({ status: "refunded", refundAmountPennies: 9000 });
  });

  it("changing to none due keeps what Stripe itself refunded", async () => {
    const id = await paid({ type: "event_ticket", refundNote: owedNote, metadata: { refundOwed: 9000 } });
    await settle(treasurer, id, { outcome: "refunded", reason: "Bank transfer" });
    listed = [refund("succeeded")];
    await stripe.applySettlement({ kind: "record_refund", paymentIntentId: "pi_1", refundedPennies: 9000, refundId: "re_1" });
    await change(treasurer, id, { outcome: "not_due", reason: "Transfer recalled" });
    expect(await row(id)).toMatchObject({ status: "refunded", refundAmountPennies: 9000, metadata: { refundElsewhere: 0 } });
    expect((await row(id)).metadata).not.toHaveProperty("refundExcess");
  });

  it("the wider read: an old refund beside a failed one brings no email either", async () => {
    const id = await paid({ memberId: await payer(), type: "event_ticket", status: "refunded", refundAmountPennies: 9000 });
    listed = [aged(40, refund("failed", 9000, "re_1", { harbour_contribution: id, harbour_claim: "0" })), aged(40, refund("succeeded", 4500, "re_2"))];
    expect(await sweep(new Date(), { countOnly: true })).toMatchObject({ failed: [id], made: [id], notified: [] });
    await sweep();
    expect(await row(id)).toMatchObject({ refundAmountPennies: 4500 });
    expect(sent).toHaveLength(0);
  });

  it("a note with no figure is not settled without an amount", async () => {
    const id = await paid({ type: "event_ticket", refundNote: "Refund owed — Stripe was not configured when this was cancelled." });
    await expect(settle(treasurer, id, { outcome: "refunded", reason: "Cash", amount: undefined })).rejects.toThrow("Enter an amount");
  });

  it("count only: an imported order's fee is not listed as to be recorded", async () => {
    await paid({ type: "event_ticket", status: "refunded", refundAmountPennies: 9000, refundedAt: new Date(), metadata: { wpOrderId: "1" } });
    listed = [refund("succeeded", 9500)];
    expect(await sweep(new Date(), { countOnly: true })).toMatchObject({ made: [] });
  });

  it("changing an unconfirmed claim to none due releases its key", async () => {
    const id = await paid({ refundAmountPennies: 9000, refundedAt: new Date(), refundNote: UNCONFIRMED, metadata: { refundUnconfirmed: { "0": 9000 }, refundUnanswered: 9000, refundClaimedAt: { "0": new Date(Date.now() - DAY).toISOString() } } });
    await settle(treasurer, id, { outcome: "refunded", reason: "Bank" });
    await change(treasurer, id, { outcome: "not_due", reason: "No" });
    expect((await row(id)).metadata).toMatchObject({ refundReleased: 1 });
  });

  it("one status each, with the reason Harbour knows", async () => {
    const id = await paid({ refundNote: "Refund FAILED — needs manual attention in Stripe. lost_or_stolen_card", metadata: { refundOwed: 4500 } });
    const { getContribution } = await import("../../src/services/donations.js");
    const { paymentStatusLabel } = await import("../../src/lib/refund-state.js");
    const seen = (await getContribution(treasurer, id))!;
    expect(paymentStatusLabel(seen.status, seen.refund)).toBe("Refund owed");
    expect(seen.refundWhy).toBe("The bank rejected it.");
  });

  it("an imported order's fee difference is not said to be refunded twice", async () => {
    const id = await paid({ type: "event_ticket", status: "refunded", refundAmountPennies: 9000, refundedAt: new Date(), metadata: { wpOrderId: "1" } });
    listed = [refund("succeeded", 9500)];
    await sweep();
    expect((await row(id)).metadata).not.toHaveProperty("refundExcess");
    expect(await actions()).not.toContain("payment.refund_excess");
  });
});
