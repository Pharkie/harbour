import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// A refund issued in the Stripe DASHBOARD, end to end into the ledger and out the
// other side into the Sales report.
//
// This is the loop that was broken: the Sales report flags a payment as "refund
// owed — needs attention in Stripe", staff go and refund it there, and nothing came
// back. Net overstated income permanently and the row never left the flagged list,
// so the report's own advice made its numbers worse.
describe.skipIf(!hasDb)("dashboard refunds reach the ledger (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let reports: typeof import("../../src/services/reports.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000d1", role: "superadmin" as const };
  const period = { from: "2026-07-01", to: "2026-07-31" };
  const NOW = new Date("2026-07-27T00:00:00Z");

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    stripe = await import("../../src/services/stripe.js");
    reports = await import("../../src/services/reports.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  /** A settled payment, optionally already flagged as owing a refund. */
  const aPayment = async (pennies: number, note?: string) => {
    const [c] = await db
      .insert(schema.contributions)
      .values({
        type: "event_ticket",
        amountPennies: pennies,
        status: "succeeded",
        stripePaymentIntentId: `pi_test_${pennies}`,
        refundNote: note ?? null,
        createdAt: new Date("2026-07-10T12:00:00Z"),
      })
      .returning();
    return c!;
  };

  /**
   * ONE PAYMENT, TWO LEDGER LINES — a booking with a donation added to it.
   * `createCombinedCheckout` sends both as line items on one Checkout Session and
   * `settle_contribution` stamps the SAME payment intent on both, deliberately:
   * the donation keeps its own type and fund so it reaches the donations report
   * and Gift Aid, and the payer pays once.
   */
  const aCombinedPayment = async (ticketPennies: number, donationPennies: number) => {
    const intent = `pi_combined_${ticketPennies}_${donationPennies}`;
    const mk = async (type: "event_ticket" | "donation", pennies: number) =>
      (
        await db
          .insert(schema.contributions)
          .values({ type, amountPennies: pennies, status: "succeeded", stripePaymentIntentId: intent, createdAt: new Date("2026-07-10T12:00:00Z") })
          .returning()
      )[0]!;
    return { intent, ticket: await mk("event_ticket", ticketPennies), donation: await mk("donation", donationPennies) };
  };

  it("allocates a loss delivered before a booking and gift settle, once across both lines", async () => {
    const { ticket, donation, intent } = await aCombinedPayment(4000, 1000);
    await db.update(schema.contributions).set({ status: "pending", stripePaymentIntentId: null }).where(eq(schema.contributions.stripePaymentIntentId, intent));
    const loss = { kind: "record_dispute", disputeId: "du_early", paymentIntentId: intent, outcome: "lost", amountPennies: 1000 } as const;
    await stripe.applySettlement(loss);
    await stripe.applySettlement({
      kind: "settle_contribution", contributionId: ticket.id, alsoContributionIds: [donation.id],
      paymentIntentId: intent, invoiceId: null, customerEmail: null, customerName: null,
    });
    expect((await stripe.applySettlement(loss)).changed).toBe(0);
    expect((await row(ticket.id)).refundAmountPennies).toBe(800);
    expect((await row(donation.id)).refundAmountPennies).toBe(200);
  });

  const sales = () => reports.runReport(admin, "sales", { period, now: NOW });
  const row = async (id: string) => (await db.select().from(schema.contributions).where(eq(schema.contributions.id, id)))[0]!;

  it("a full dashboard refund nets out of Sales and clears the owed flag", async () => {
    const c = await aPayment(5000, "Refund owed — Stripe was not configured when this was cancelled.");

    // Before: counted in full, and flagged as needing a human.
    const before = await sales();
    expect(before.totals?.[5]).toBe(5000); // net
    expect(before.notes?.some((n) => /refund owed/i.test(n))).toBe(true);

    await stripe.applySettlement({ kind: "record_refund", paymentIntentId: "pi_test_5000", refundedPennies: 5000, refundId: "re_1" });

    const after = await row(c.id);
    expect(after.status).toBe("refunded");
    expect(after.refundAmountPennies).toBe(5000);
    expect(after.stripeRefundId).toBe("re_1");
    expect(after.refundedAt).not.toBeNull();
    // The flag must go: the attention it asked for has now happened.
    expect(after.refundNote).toBeNull();

    const report = await sales();
    expect(report.totals?.[4]).toBe(5000); // refunded column
    expect(report.totals?.[5]).toBe(0); // net
    expect(report.notes?.some((n) => /refund owed/i.test(n))).toBe(false);
  });

  it("a PARTIAL refund leaves the rest counted as income", async () => {
    await aPayment(8000);
    await stripe.applySettlement({ kind: "record_refund", paymentIntentId: "pi_test_8000", refundedPennies: 3000, refundId: "re_2" });

    const report = await sales();
    expect(report.totals?.[3]).toBe(8000); // gross unchanged — the money WAS taken
    expect(report.totals?.[4]).toBe(3000);
    expect(report.totals?.[5]).toBe(5000);
  });

  it("is idempotent — a replayed event doesn't double-count", async () => {
    // Stripe retries deliveries, and sends the running total each time, so applying
    // the same event twice must be a no-op rather than £100 of refunds.
    const c = await aPayment(5000);
    const s = { kind: "record_refund" as const, paymentIntentId: "pi_test_5000", refundedPennies: 5000, refundId: "re_3" };
    await stripe.applySettlement(s);
    const firstRefundedAt = (await row(c.id)).refundedAt;
    await stripe.applySettlement(s);

    const after = await row(c.id);
    expect(after.refundAmountPennies).toBe(5000);
    // The once-only claim Harbour's own refund path relies on must not be reset.
    expect(after.refundedAt?.toISOString()).toBe(firstRefundedAt?.toISOString());
    expect((await sales()).totals?.[5]).toBe(0);
  });

  it("a second partial refund records the cumulative total, not the increment", async () => {
    await aPayment(8000);
    await stripe.applySettlement({ kind: "record_refund", paymentIntentId: "pi_test_8000", refundedPennies: 2000, refundId: "re_4" });
    await stripe.applySettlement({ kind: "record_refund", paymentIntentId: "pi_test_8000", refundedPennies: 5000, refundId: "re_5" });

    const report = await sales();
    expect(report.totals?.[4]).toBe(5000); // the running total Stripe sent, not 2000+5000
    expect(report.totals?.[5]).toBe(3000);
  });

  it("does nothing for a payment intent we don't hold", async () => {
    await aPayment(5000);
    const res = await stripe.applySettlement({ kind: "record_refund", paymentIntentId: "pi_unknown", refundedPennies: 100, refundId: null });
    expect(res.changed).toBe(0);
    expect((await sales()).totals?.[5]).toBe(5000);
  });

  // ── One payment, several ledger lines ──────────────────────────────────────
  //
  // 🛑 The event carries a CHARGE total and our ledger carries LINES, and there is
  // no third thing telling us which line the money came off. Writing the total to
  // every row matching the intent counted one refund several times over.
  describe("a payment that covers two ledger lines", () => {
    it("🛑 splits a full refund between them instead of writing it to both", async () => {
      const { intent, ticket, donation } = await aCombinedPayment(1800, 1000);

      const before = await sales();
      expect(before.totals?.[5]).toBe(2800); // net, before anything went back

      await stripe.applySettlement({ kind: "record_refund", paymentIntentId: intent, refundedPennies: 2800, refundId: "re_both" });

      expect((await row(ticket.id)).refundAmountPennies).toBe(1800);
      expect((await row(donation.id)).refundAmountPennies).toBe(1000);
      const after = await sales();
      // 🛑 THE NUMBER THE Society READS. Broadcasting the total wrote 2800 to each
      // row, so Net came out at 2800 − 5600 = −2800: the Society's income
      // understated for ever by the size of the refund, in a report nothing
      // reconciles against Stripe.
      expect(after.totals?.[4]).toBe(2800);
      expect(after.totals?.[5]).toBe(0);
      // Both lines went back in full, so both are refunded lines.
      expect((await row(ticket.id)).status).toBe("refunded");
      expect((await row(donation.id)).status).toBe("refunded");
    });

    it("🛑 a PARTIAL refund claims neither line, so the booking can still be refunded", async () => {
      // The harm that is not a wrong number. Refunding just the £10 donation in
      // the dashboard also stamped `refunded_at` on the £18 booking — and that
      // column is the once-only claim `refundContribution` reads before it calls
      // Stripe. Cancelling the booking afterwards answered `already_refunded` and
      // the attendee never got their money back.
      const { intent, ticket, donation } = await aCombinedPayment(1800, 1000);

      await stripe.applySettlement({ kind: "record_refund", paymentIntentId: intent, refundedPennies: 1000, refundId: "re_part" });

      expect((await row(ticket.id)).refundedAt).toBeNull();
      expect((await row(donation.id)).refundedAt).toBeNull();
      expect((await row(ticket.id)).status).toBe("succeeded");
      // And the money still adds up: £10 back, £18 still the Society's.
      const report = await sales();
      expect(report.totals?.[4]).toBe(1000);
      expect(report.totals?.[5]).toBe(1800);
    });

    it("a refund Harbour issued against ONE line keeps its own attribution", async () => {
      // Harbour's refund path refunds a named contribution in full and records it
      // there. The charge event that follows must not re-spread that across the
      // other line — the attribution is already right, and it is the only one in
      // this whole story that is not a guess.
      const { intent, ticket, donation } = await aCombinedPayment(1800, 1000);
      await db
        .update(schema.contributions)
        .set({ status: "refunded", refundedAt: new Date("2026-07-20T00:00:00Z"), refundAmountPennies: 1000, stripeRefundId: "re_harbour" })
        .where(eq(schema.contributions.id, donation.id));

      await stripe.applySettlement({ kind: "record_refund", paymentIntentId: intent, refundedPennies: 1000, refundId: "re_echo" });

      expect((await row(donation.id)).refundAmountPennies).toBe(1000);
      expect((await row(ticket.id)).refundAmountPennies).toBeNull();
      expect((await row(ticket.id)).status).toBe("succeeded");
      expect((await sales()).totals?.[5]).toBe(1800);
    });

    it("a SECOND dashboard refund on the same charge still lands, and totals correctly", async () => {
      // The running total grows. A row that is only partly refunded is not yet
      // accounted for, so the second event re-spreads the whole figure rather than
      // treating the first partial as settled and losing the difference.
      const { intent, ticket, donation } = await aCombinedPayment(1800, 1000);

      await stripe.applySettlement({ kind: "record_refund", paymentIntentId: intent, refundedPennies: 1000, refundId: "re_first" });
      await stripe.applySettlement({ kind: "record_refund", paymentIntentId: intent, refundedPennies: 2800, refundId: "re_second" });

      expect((await row(ticket.id)).refundAmountPennies).toBe(1800);
      expect((await row(donation.id)).refundAmountPennies).toBe(1000);
      expect((await sales()).totals?.[5]).toBe(0);
    });

    it("is idempotent — a replayed event leaves both lines exactly as they were", async () => {
      const { intent, ticket, donation } = await aCombinedPayment(1800, 1000);
      const s = { kind: "record_refund" as const, paymentIntentId: intent, refundedPennies: 2800, refundId: "re_replay" };

      await stripe.applySettlement(s);
      const claimed = (await row(ticket.id)).refundedAt;
      const res = await stripe.applySettlement(s);

      expect(res.changed).toBe(0);
      expect((await row(ticket.id)).refundedAt?.toISOString()).toBe(claimed?.toISOString());
      expect((await row(ticket.id)).refundAmountPennies).toBe(1800);
      expect((await row(donation.id)).refundAmountPennies).toBe(1000);
      expect((await sales()).totals?.[5]).toBe(0);
    });
  });
});
