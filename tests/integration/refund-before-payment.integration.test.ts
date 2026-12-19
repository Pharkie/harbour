import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// What Stripe says is refunded on a charge, by payment intent. Set per test.
const refundedOnStripe = new Map<string, number>();
vi.mock("../../src/services/stripe-client.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/stripe-client.js")>()),
  isStripeConfigured: () => true,
  getStripe: () => ({
    paymentIntents: {
      retrieve: async (id: string) => ({ id, latest_charge: { amount_refunded: refundedOnStripe.get(id) ?? 0 } }),
    },
  }),
}));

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
});
