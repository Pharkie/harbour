import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Office-recorded payments write NO Stripe payment-intent id. A fabricated one
// (`stub_<hex>`) would put fake Stripe references in the ledger the Sales report
// reads, and — because refundContribution guards on `!paymentIntentId` to mean
// "Stripe took no money" — a truthy stub would PASS that guard, so a refund
// would call Stripe about a payment it has never heard of.
describe.skipIf(!hasDb)("manual payments are honest about their source", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let stripe: typeof import("../../src/services/stripe.js");

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    stripe = await import("../../src/services/stripe.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  const manualPayment = async () => {
    const [c] = await db
      .insert(schema.contributions)
      .values({ type: "registration_fee", amountPennies: 5500, status: "succeeded", source: "manual" })
      .returning();
    return c!;
  };

  it("carries no Stripe reference at all", async () => {
    const c = await manualPayment();
    expect(c.stripePaymentIntentId).toBeNull();
    expect(c.source).toBe("manual");
  });

  it("refunding one does NOT try to reverse a Stripe payment", async () => {
    // A stub id is truthy, so a "no money was taken" guard that checks only
    // for an id would let it through and ask Stripe to refund a fiction.
    const c = await manualPayment();
    const res = await stripe.refundContribution(c.id);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.refunded).toBe(false);
    if (res.ok && !res.refunded) expect(res.reason).toBe("manual_payment");
  });

  it("says how to actually refund it, rather than 'nothing to refund'", async () => {
    // "Nothing to refund" would read as "there was no money" — there was; it just
    // didn't come through Stripe, so it has to go back the way it came.
    const c = await manualPayment();
    await stripe.refundContribution(c.id);
    const [after] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, c.id));
    expect(after!.refundNote).toMatch(/recorded by the office/i);
    expect(after!.refundNote).toMatch(/refund it the way it was taken/i);
    // And it must NOT be marked refunded — no money has moved yet.
    expect(after!.status).toBe("succeeded");
    expect(after!.refundedAt).toBeNull();
  });

  it("still counts as real income in the Sales report", async () => {
    // Manual doesn't mean unreal — the Society was paid.
    const reports = await import("../../src/services/reports.js");
    await db
      .insert(schema.contributions)
      .values({ type: "registration_fee", amountPennies: 5500, status: "succeeded", source: "manual", createdAt: new Date("2026-07-10T12:00:00Z") });
    const t = await reports.runReport({ id: "00000000-0000-0000-0000-0000000000b1", role: "superadmin" }, "sales", {
      period: { from: "2026-07-01", to: "2026-07-31" },
      now: new Date("2026-07-27T00:00:00Z"),
    });
    expect(t.totals?.[5]).toBe(5500);
  });
});
