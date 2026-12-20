import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// What Stripe says is refunded on a charge, by payment intent. Set per test.
const refundedOnStripe = new Map<string, number>();
/** How the next read answers: a charge, nothing expanded, no charge, or a fault. */
let readMode: "charge" | "unexpanded" | "none" | "fault" = "charge";
vi.mock("../../src/services/stripe-client.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/stripe-client.js")>()),
  isStripeConfigured: () => true,
  getStripe: () => ({
    paymentIntents: {
      retrieve: async (id: string) => {
        if (readMode === "fault") throw new Error("Stripe is down");
        const latest_charge = readMode === "unexpanded" ? "ch_1" : readMode === "none" ? null : { amount_refunded: refundedOnStripe.get(id) ?? 0 };
        return { id, latest_charge };
      },
    },
  }),
}));

/** Every email handed to SES. */
const sent: { to: string; subject: string; text: string }[] = [];
vi.mock("../../src/services/email.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/email.js")>()),
  sendEmail: async (msg: { to: string; subject: string; text: string }) => {
    sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
    return { ok: true, id: `ses_${sent.length}` };
  },
}));
const refundNotices = () => sent.filter((m) => m.subject.includes("refunded"));

const hasDb = await testDbAvailable();

// 🛑 A DASHBOARD REFUND MUST NEVER BE LOST, WHATEVER THE ORDER THE EVENTS ARRIVE
// IN. `charge.refunded` for a payment not yet recorded matches nothing and is
// answered 200, so Stripe never sends it again; the payment then settles with
// no refund on it. Settlement therefore reads the charge's refunded amount.
describe.skipIf(!hasDb)("a refund that beats its payment (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let stripe: typeof import("../../src/services/stripe.js");

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    stripe = await import("../../src/services/stripe.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    refundedOnStripe.clear();
    sent.length = 0;
    readMode = "charge";
  });

  const aPending = async (pennies = 5000) =>
    (await db.insert(schema.contributions).values({ type: "donation", amountPennies: pennies, status: "pending" }).returning())[0]!;
  const row = async (id: string) => (await db.select().from(schema.contributions).where(eq(schema.contributions.id, id)))[0]!;
  const settle = (id: string, intent: string) =>
    stripe.applySettlement({ kind: "settle_contribution", contributionId: id, paymentIntentId: intent, invoiceId: null, customerEmail: null, customerName: null });
  const refund = (intent: string, refundedPennies: number) =>
    stripe.applySettlement({ kind: "record_refund", paymentIntentId: intent, refundedPennies, refundId: "re_1" });

  it("refund first, then settle: the payment is recorded as refunded", async () => {
    const c = await aPending();
    expect((await refund("pi_early", 5000)).changed).toBe(0); // matches nothing: the lost event
    refundedOnStripe.set("pi_early", 5000);
    await settle(c.id, "pi_early");
    const after = await row(c.id);
    expect(after.status).toBe("refunded");
    expect(after.refundAmountPennies).toBe(5000);
  });

  it("settle first, then refund: still refunded, once", async () => {
    const c = await aPending();
    await settle(c.id, "pi_late");
    refundedOnStripe.set("pi_late", 5000);
    await refund("pi_late", 5000);
    const after = await row(c.id);
    expect(after.status).toBe("refunded");
    expect(after.refundAmountPennies).toBe(5000);
    // A redelivered settle finds Stripe saying the same and adds nothing.
    await settle(c.id, "pi_late");
    expect((await row(c.id)).refundAmountPennies).toBe(5000);
  });

  it("a partial refund that beat the payment is carried at its amount and stays succeeded", async () => {
    const c = await aPending();
    await refund("pi_part", 1200);
    refundedOnStripe.set("pi_part", 1200);
    await settle(c.id, "pi_part");
    const after = await row(c.id);
    expect(after.status).toBe("succeeded");
    expect(after.refundAmountPennies).toBe(1200);
  });

  it("a payment with nothing refunded settles untouched", async () => {
    const c = await aPending();
    await settle(c.id, "pi_clean");
    const after = await row(c.id);
    expect(after.status).toBe("succeeded");
    expect(after.refundAmountPennies).toBeNull();
  });

  it("a refund of a payment Harbour never made is acknowledged without a write", async () => {
    // A WordPress-era or Dashboard charge: no row carries its intent, ever.
    const result = await refund("pi_not_ours", 3000);
    expect(result.changed).toBe(0);
    expect(await db.select().from(schema.contributions)).toHaveLength(0);
  });

  const aMemberPayer = async (email: string) =>
    (await db.insert(schema.members).values({ email, firstName: "Jo", lastName: "Payer" }).returning())[0]!;

  it("tells the payer once, in the right amount, whichever order the refund and the payment arrive in", async () => {
    const early = await aMemberPayer("early@example.org");
    const c1 = (await db.insert(schema.contributions).values({ memberId: early.id, type: "donation", amountPennies: 5000, status: "pending" }).returning())[0]!;
    await refund("pi_n1", 2000);
    refundedOnStripe.set("pi_n1", 2000);
    await settle(c1.id, "pi_n1");
    await settle(c1.id, "pi_n1");
    await refund("pi_n1", 2000); // Stripe redelivers the event: still once
    expect(refundNotices().map((m) => [m.to, m.subject])).toEqual([["early@example.org", "We’ve refunded £20"]]);

    sent.length = 0;
    const late = await aMemberPayer("late@example.org");
    const c2 = (await db.insert(schema.contributions).values({ memberId: late.id, type: "donation", amountPennies: 5000, status: "pending" }).returning())[0]!;
    await settle(c2.id, "pi_n2");
    refundedOnStripe.set("pi_n2", 2000);
    await refund("pi_n2", 2000);
    expect(refundNotices().map((m) => [m.to, m.subject])).toEqual([["late@example.org", "We’ve refunded £20"]]);
  });

  it("a guest who was refunded before the payment settled is linked, and told", async () => {
    const c = (await db.insert(schema.contributions).values({ type: "donation", amountPennies: 5000, status: "pending" }).returning())[0]!;
    await refund("pi_guest", 5000);
    refundedOnStripe.set("pi_guest", 5000);
    await stripe.applySettlement({ kind: "settle_contribution", contributionId: c.id, paymentIntentId: "pi_guest", invoiceId: null, customerEmail: "guest@example.org", customerName: "Gus Guest" });
    const after = await row(c.id);
    expect(after.memberId).not.toBeNull();
    expect(after.status).toBe("refunded");
    expect(refundNotices().map((m) => m.to)).toEqual(["guest@example.org"]);
  });

  it("one payment on two rows: the early refund is spread over both and adds up", async () => {
    const intent = "pi_two";
    const mk = async (type: "event_ticket" | "donation", pennies: number) =>
      (await db.insert(schema.contributions).values({ type, amountPennies: pennies, status: "pending" }).returning())[0]!;
    const a = await mk("event_ticket", 4000);
    const b = await mk("donation", 1000);
    await refund(intent, 1000);
    refundedOnStripe.set(intent, 1000);
    await stripe.applySettlement({ kind: "settle_contribution", contributionId: a.id, alsoContributionIds: [b.id], paymentIntentId: intent, invoiceId: null, customerEmail: null, customerName: null });
    const [ra, rb] = [await row(a.id), await row(b.id)];
    expect((ra.refundAmountPennies ?? 0) + (rb.refundAmountPennies ?? 0)).toBe(1000);
    expect(ra.refundAmountPennies).toBe(800);
    expect(ra.status).toBe("succeeded");
  });

  it("a second partial after an early one lands in its own amount, and is told in its own amount", async () => {
    const m = await aMemberPayer("two@example.org");
    const c = (await db.insert(schema.contributions).values({ memberId: m.id, type: "donation", amountPennies: 5000, status: "pending" }).returning())[0]!;
    await refund("pi_p2", 1200);
    refundedOnStripe.set("pi_p2", 1200);
    await settle(c.id, "pi_p2");
    refundedOnStripe.set("pi_p2", 3000);
    await refund("pi_p2", 3000);
    expect((await row(c.id)).refundAmountPennies).toBe(3000);
    expect(refundNotices().map((x) => x.subject)).toEqual(["We’ve refunded £12", "We’ve refunded £18"]);
  });

  it("a Stripe that cannot be read fails the settlement for a retry, after the payment is recorded", async () => {
    const c = await aPending();
    readMode = "fault";
    const delivery = settle(c.id, "pi_dark");
    await expect(delivery).rejects.toBeInstanceOf(stripe.RefundReadFailed);
    await expect(delivery).rejects.toMatchObject({ changed: 1 });
    expect((await row(c.id)).status).toBe("succeeded");
    await expect(settle(c.id, "pi_dark")).rejects.toMatchObject({ changed: 0 });
    readMode = "charge";
    refundedOnStripe.set("pi_dark", 5000);
    expect((await settle(c.id, "pi_dark")).changed).toBe(0); // the retry
    expect((await row(c.id)).status).toBe("refunded");
  });

  it("a charge that cannot be read is logged, not taken as nothing refunded", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const mode of ["unexpanded", "none"] as const) {
      readMode = mode;
      const c = await aPending();
      await settle(c.id, `pi_${mode}`);
      expect((await row(c.id)).refundAmountPennies).toBeNull();
    }
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0]![0]).toContain("pi_unexpanded");
    warn.mockRestore();
  });

  it("a refund event without a refund id leaves a stored refund id alone", async () => {
    const c = await aPending();
    await settle(c.id, "pi_id");
    await refund("pi_id", 1000); // re_1
    refundedOnStripe.set("pi_id", 2000);
    await settle(c.id, "pi_id"); // the read has no refund id
    expect((await row(c.id)).stripeRefundId).toBe("re_1");
  });
});
