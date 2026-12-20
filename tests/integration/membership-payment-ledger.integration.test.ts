import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * 🛑 A MEMBERSHIP PAYMENT REACHES THE MONEY LIST.
 *
 * Every membership's money arrives as a paid Stripe invoice
 * (`invoice.payment_succeeded` → `renew_membership`), and Payments, the Sales
 * report and a person's Payments total read only `contributions`. So the
 * settlement writes one `subscription` row per paid invoice, and these tests
 * hold the four ways that goes wrong: a redelivery counted twice, a first
 * invoice that overtakes its Checkout Session left unrecorded, a refused
 * membership taking its money off the books, and a Dashboard refund that never
 * nets off.
 *
 * Stripe is live and faked, because the payment intent that a refund names is
 * asked of Stripe (`invoicePayments.list`); without a key the row is written
 * with none, which stripe-settlement.integration.test.ts holds.
 */

/** Invoice id → the payment intent that paid it. Absent: Stripe is unreachable. */
const paidBy = new Map<string, string>();
/** Payment intent → pennies already refunded on its charge, as Stripe would say. */
const refundedOn = new Map<string, number>();

vi.mock("stripe", () => {
  class FakeStripeError extends Error {}
  class FakeStripe {
    static errors = { StripeError: FakeStripeError };
    invoicePayments = {
      list: async (params: { invoice?: string; status?: string }) => {
        const pi = params.invoice ? paidBy.get(params.invoice) : undefined;
        if (!pi) throw new FakeStripeError("Stripe is having a bad night");
        return { data: params.status === "paid" ? [{ payment: { type: "payment_intent", payment_intent: pi } }] : [] };
      },
    };
    // Settlement asks what is already refunded on the charge: nothing here.
    paymentIntents = { retrieve: async (id: string) => ({ latest_charge: { amount_refunded: refundedOn.get(id) ?? 0 } }) };
    // Read by the best-effort card capture and activation tidy-up, both of
    // which swallow a refusal; nothing here is about them.
    subscriptions = {
      retrieve: async () => {
        throw new FakeStripeError("not faked");
      },
    };
  }
  return { default: FakeStripe };
});

const { sendSystemEmail } = vi.hoisted(() => ({
  sendSystemEmail: vi.fn(async (_key: string, _to: string | string[], _opts: unknown) => ({ result: { ok: true as const }, subject: "s", text: "t", html: "<p>t</p>" })),
}));
vi.mock("../../src/services/system-emails.js", async (original) => ({ ...(await original<typeof import("../../src/services/system-emails.js")>()), sendSystemEmail }));

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("membership payments in the money ledger (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let reports: typeof import("../../src/services/reports.js");
  let donations: typeof import("../../src/services/donations.js");
  let members: typeof import("../../src/services/members.js");
  let tierId: string;
  let n = 0;
  const superadmin = { id: "00000000-0000-4000-8000-00000000a11d", role: "superadmin" } as never;

  beforeAll(async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    stripe = await import("../../src/services/stripe.js");
    reports = await import("../../src/services/reports.js");
    donations = await import("../../src/services/donations.js");
    members = await import("../../src/services/members.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.committeePositions).values({ title: "Membership Secretary", mailbox: "membership@example.org" });
    sendSystemEmail.mockClear();
    paidBy.clear();
    refundedOn.clear();
    const [t] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk" })
      .returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
  });

  async function aMember(opts: { subscriptionId?: string | null; filingState?: "member" | "archived" } = {}) {
    const [m] = await db
      .insert(schema.members)
      .values({ email: `payer-${n++}@example.org`, firstName: "Ruth", lastName: "Aldous", filingState: opts.filingState ?? "member" })
      .returning({ id: schema.members.id });
    if (opts.subscriptionId !== null) {
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "active", renewalType: "auto", stripeSubscriptionId: opts.subscriptionId ?? `sub_${n}`, startedAt: new Date("2025-07-01T00:00:00Z") });
    }
    return m!.id;
  }

  const renewal = (o: { subscriptionId: string; invoiceId: string; amount?: number; billingReason?: string; paidAt?: Date; memberId?: string; customerId?: string }) => ({
    kind: "renew_membership" as const,
    subscriptionId: o.subscriptionId,
    currentPeriodEnd: new Date("2027-07-01T00:00:00Z"),
    invoiceId: o.invoiceId,
    billingReason: o.billingReason ?? "subscription_cycle",
    amountPaidPennies: o.amount ?? 5000,
    customerId: o.customerId ?? null,
    subscriptionMemberId: o.memberId ?? null,
    subscriptionTierId: o.memberId ? tierId : null,
    occurredAt: new Date("2026-07-01T09:00:00Z"),
    paidAt: o.paidAt ?? new Date("2026-07-01T10:00:00Z"),
  });

  const ledger = (invoiceId: string) =>
    db.select().from(schema.contributions).where(and(eq(schema.contributions.type, "subscription"), eq(schema.contributions.stripeInvoiceId, invoiceId)));

  it("a paid renewal is one Membership payment, dated when it was paid, and a redelivery adds nothing", async () => {
    const member = await aMember({ subscriptionId: "sub_ruth" });
    paidBy.set("in_ruth_2026", "pi_ruth_2026");

    await stripe.applySettlement(renewal({ subscriptionId: "sub_ruth", invoiceId: "in_ruth_2026", paidAt: new Date("2026-07-03T14:00:00Z") }));
    await stripe.applySettlement(renewal({ subscriptionId: "sub_ruth", invoiceId: "in_ruth_2026", paidAt: new Date("2026-07-03T14:00:00Z") }));

    const rows = await ledger("in_ruth_2026");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ memberId: member, amountPennies: 5000, status: "succeeded", source: "stripe", stripePaymentIntentId: "pi_ruth_2026" });
    expect(rows[0]!.createdAt.toISOString()).toBe("2026-07-03T14:00:00.000Z");

    // Next year's invoice is a second payment, not a duplicate of the first.
    await stripe.applySettlement(renewal({ subscriptionId: "sub_ruth", invoiceId: "in_ruth_2027", paidAt: new Date("2027-07-03T14:00:00Z") }));
    const all = await db.select().from(schema.contributions).where(eq(schema.contributions.memberId, member));
    expect(all).toHaveLength(2);
  });

  it("the unique index holds even if two deliveries both get past the read", async () => {
    await aMember({ subscriptionId: "sub_race" });
    await Promise.all([
      stripe.applySettlement(renewal({ subscriptionId: "sub_race", invoiceId: "in_race" })),
      stripe.applySettlement(renewal({ subscriptionId: "sub_race", invoiceId: "in_race" })),
    ]);
    expect(await ledger("in_race")).toHaveLength(1);
  });

  it("a first invoice that overtakes its Checkout Session is recorded once, against the joiner", async () => {
    // A joiner: a pending membership from the join form, no subscription yet.
    const [m] = await db.insert(schema.members).values({ email: "joiner@example.org", firstName: "Tom", lastName: "Reyes" }).returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "pending" });
    paidBy.set("in_join", "pi_join");

    await stripe.applySettlement(renewal({ subscriptionId: "sub_join", invoiceId: "in_join", billingReason: "subscription_create", memberId: m!.id, customerId: "cus_join" }));
    // …then the session it overtook.
    await stripe.applySettlement({ kind: "activate_membership", subscriptionId: "sub_join", customerId: "cus_join", memberId: m!.id, tierId, rejoinMemberId: null, rejoinMarketingOptIn: false, occurredAt: new Date("2026-07-01T08:59:00Z") });

    const rows = await db.select().from(schema.contributions).where(eq(schema.contributions.memberId, m!.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: "subscription", amountPennies: 5000, stripeInvoiceId: "in_join", stripePaymentIntentId: "pi_join" });
  });

  it("an invoice that took nothing writes nothing: a free first year, a card saved ahead of the renewal", async () => {
    await aMember({ subscriptionId: "sub_free" });
    await stripe.applySettlement(renewal({ subscriptionId: "sub_free", invoiceId: "in_free", amount: 0, billingReason: "subscription_create" }));
    expect(await ledger("in_free")).toHaveLength(0);
  });

  it("🛑 a membership refused to an archived person still has its money on the books", async () => {
    const member = await aMember({ subscriptionId: "sub_stale", filingState: "archived" });
    await stripe.applySettlement(renewal({ subscriptionId: "sub_stale", invoiceId: "in_stale" }));

    const rows = await ledger("in_stale");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.memberId).toBe(member);
    // The membership itself was refused, as before, and filed for the office.
    const audit = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "membership.archived_payment"));
    expect(audit).toHaveLength(1);
  });

  const officeNotices = () => sendSystemEmail.mock.calls.filter(([key]) => key === "payment-held-office");

  it.each(["treasurer@example.org", "Membership@example.org"])("alerts distinct role mailboxes once on replay (%s)", async (mailbox) => {
    await db.insert(schema.committeePositions).values({ title: "Treasurer", mailbox });
    await aMember({ subscriptionId: "sub_shared", filingState: "archived" });
    const paid = { ...renewal({ subscriptionId: "sub_shared", invoiceId: "in_shared" }), currency: "gbp" };
    await Promise.all([stripe.applySettlement(paid), stripe.applySettlement(paid)]);
    const expected = mailbox.startsWith("treasurer") ? ["membership@example.org", mailbox] : ["membership@example.org"];
    expect(officeNotices().map(([, to]) => to)).toEqual(expected);
  });

  it("emails the office once for each archived payment, even with simultaneous replays", async () => {
    await aMember({ subscriptionId: "sub_archived", filingState: "archived" });
    const paid = { ...renewal({ subscriptionId: "sub_archived", invoiceId: "in_archived" }), currency: "gbp" };
    await Promise.all([stripe.applySettlement(paid), stripe.applySettlement(paid)]);
    await stripe.applySettlement({ ...paid, invoiceId: "in_archived_later" });
    expect(officeNotices()).toHaveLength(2);
    const { baseUrl } = await import("../../src/lib/env.js");
    expect(officeNotices()[0]).toEqual(["payment-held-office", "membership@example.org", {
      ctaUrl: `${baseUrl()}/admin/notifications`,
    }]);
    await stripe.applySettlement({ kind: "resume_membership", subscriptionId: "sub_archived" });
    expect(officeNotices()).toHaveLength(2);
  });

  it("files both archived refusal effects for the first payment but emails the office once", async () => {
    const id = await aMember({ subscriptionId: "sub_first_archived", filingState: "archived" });
    const checkout = { kind: "activate_membership" as const, subscriptionId: "sub_first_archived", invoiceId: "in_first_archived", customerId: null, memberId: id, tierId, rejoinMemberId: null, rejoinMarketingOptIn: false, amountTotalPennies: 5000, currency: "gbp" };
    const invoice = { ...renewal({ subscriptionId: "sub_first_archived", invoiceId: "in_first_archived", billingReason: "subscription_create" }), currency: "gbp" };
    expect((await stripe.applySettlement(checkout)).changed).toBe(0);
    expect((await stripe.applySettlement(invoice)).changed).toBe(0);
    await stripe.applySettlement(checkout);
    await stripe.applySettlement(invoice);

    const audit = await db.select().from(schema.auditLog).where(and(eq(schema.auditLog.subjectId, id), eq(schema.auditLog.action, "membership.archived_payment")));
    expect(audit.map((row) => row.detail?.effect).sort()).toEqual(["activate_membership", "renew_membership"]);
    expect(officeNotices()).toHaveLength(1);
  });

  it("propagates a failed audit insert without consuming the payment's notice claim", async () => {
    const { fileHeldMembershipPayment } = await import("../../src/services/stripe-held-payment-notice.js");
    const id = await aMember({ subscriptionId: "sub_audit_failure", filingState: "archived" });
    const entry = { action: "membership.archived_payment" as const, subjectId: id, subjectLabel: "Ruth Aldous", detail: { effect: "activate_membership" } };
    const payment = { key: "sub_audit_failure", pennies: 5000, currency: "gbp", ref: "in_audit_failure" };
    // A missing foreign-key subject makes the actual audit write fail.
    await expect(fileHeldMembershipPayment({ ...entry, subjectId: "00000000-0000-4000-8000-000000000000" }, payment)).rejects.toThrow();
    expect(officeNotices()).toHaveLength(0);

    await fileHeldMembershipPayment(entry, payment);
    expect(officeNotices()).toHaveLength(1);
    const audit = await db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, id));
    expect(audit).toHaveLength(1);
  });

  it("keeps a paid refusal filed with no configured role mailbox", async () => {
    await db.delete(schema.committeePositions);
    await aMember({ subscriptionId: "sub_no_mailbox", filingState: "archived" });
    const paid = { ...renewal({ subscriptionId: "sub_no_mailbox", invoiceId: "in_no_mailbox" }), currency: "gbp" };
    await stripe.applySettlement(paid);
    const [audit] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "membership.archived_payment"));
    expect(audit?.detail).toMatchObject({ heldPaymentNoticeKey: "in_no_mailbox", stripePaymentRef: "in_no_mailbox", paidPennies: 5000, paidCurrency: "gbp" });
    expect(officeNotices()).toHaveLength(0);
  });

  it("keeps the refusal filed when the email service throws", async () => {
    const id = await aMember({ subscriptionId: "sub_mail_failure", filingState: "archived" });
    sendSystemEmail.mockRejectedValueOnce(new Error("Mail unavailable"));
    const paid = { ...renewal({ subscriptionId: "sub_mail_failure", invoiceId: "in_mail_failure" }), currency: "gbp" };
    expect((await stripe.applySettlement(paid)).changed).toBe(0);
    const audit = await db.select().from(schema.auditLog).where(and(eq(schema.auditLog.subjectId, id), eq(schema.auditLog.action, "membership.archived_payment")));
    expect(audit).toHaveLength(1);
  });

  it("files both refusal reasons but emails once when the first payment is seen again", async () => {
    const id = await aMember({ subscriptionId: "sub_cross_reason", filingState: "archived" });
    await stripe.applySettlement({ ...renewal({ subscriptionId: "sub_cross_reason", invoiceId: "in_cross_reason", billingReason: "subscription_create" }), currency: "gbp" });
    const mismatch = { kind: "activate_membership" as const, subscriptionId: "sub_cross_reason", invoiceId: "in_cross_reason", customerId: null, memberId: id, tierId, rejoinMemberId: null, rejoinMarketingOptIn: false, amountTotalPennies: 100, currency: "gbp" };
    expect((await stripe.applySettlement(mismatch)).refused).toBe("amount_mismatch");
    const audit = await db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, id));
    expect(audit.map((row) => row.action)).toEqual(expect.arrayContaining(["membership.archived_payment", "payment.amount_mismatch"]));
    expect(officeNotices()).toHaveLength(1);
  });

  it("notifies once when a superseded subscription charges, without disturbing the current one", async () => {
    const id = await aMember({ subscriptionId: "sub_current" });
    await db.insert(schema.memberships).values({ memberId: id, tierId, status: "lapsed", stripeSubscriptionId: "sub_old" });
    const paid = { ...renewal({ subscriptionId: "sub_old", invoiceId: "in_old" }), currency: "gbp" };
    expect((await stripe.applySettlement(paid)).changed).toBe(0);
    expect((await stripe.applySettlement(paid)).changed).toBe(0);
    expect(officeNotices()).toHaveLength(1);
    expect(officeNotices()[0]?.[2]).toMatchObject({ ctaUrl: expect.stringContaining("/admin/notifications") });
    await stripe.applySettlement({ kind: "resume_membership", subscriptionId: "sub_old" });
    expect(officeNotices()).toHaveLength(1);
  });

  it("reports an amount mismatch for a guest only once, without sending to the payer", async () => {
    const [c] = await db.insert(schema.contributions).values({ type: "donation", status: "pending", amountPennies: 5000 }).returning();
    const paid = { kind: "settle_contribution" as const, contributionId: c!.id, paymentIntentId: "pi_guest", invoiceId: null, customerEmail: "guest@example.org", customerName: "Guest Person", amountTotalPennies: 100, currency: "gbp" };
    await Promise.all([stripe.applySettlement(paid), stripe.applySettlement(paid)]);
    const { baseUrl } = await import("../../src/lib/env.js");
    expect(officeNotices()).toEqual([["payment-held-office", "membership@example.org", {
      ctaUrl: `${baseUrl()}/admin/notifications`,
    }]]);
  });

  it("an unreachable Stripe costs the row its payment intent, not the row", async () => {
    await aMember({ subscriptionId: "sub_dark" });
    await stripe.applySettlement(renewal({ subscriptionId: "sub_dark", invoiceId: "in_dark" }));
    const rows = await ledger("in_dark");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.stripePaymentIntentId).toBeNull();
  });

  it("a refund issued in the Stripe Dashboard nets off the membership payment", async () => {
    await aMember({ subscriptionId: "sub_back" });
    paidBy.set("in_back", "pi_back");
    await stripe.applySettlement(renewal({ subscriptionId: "sub_back", invoiceId: "in_back" }));

    await stripe.applySettlement({ kind: "record_refund", paymentIntentId: "pi_back", refundedPennies: 5000, refundId: "re_back" });

    const [row] = await ledger("in_back");
    expect(row).toMatchObject({ status: "refunded", refundAmountPennies: 5000, stripeRefundId: "re_back" });
  });

  it("Payments, the Sales report and the person's own payments all show it", async () => {
    const member = await aMember({ subscriptionId: "sub_seen" });
    await stripe.applySettlement(renewal({ subscriptionId: "sub_seen", invoiceId: "in_seen", amount: 6000, paidAt: new Date("2026-07-10T12:00:00Z") }));

    const list = await donations.listContributions(superadmin);
    expect(list.filter((r) => r.kind === "membership").map((r) => r.amountPennies)).toEqual([6000]);

    const sales = await reports.runReport(superadmin, "sales", { period: { from: "2026-07-01", to: "2026-07-31" }, now: new Date("2026-07-26T00:00:00Z") });
    const allMonths = sales.rows.find((r) => r.cells[0] === "Membership subscriptions" && r.cells[1] === "All months");
    expect(allMonths?.cells.slice(2)).toEqual([1, 6000, 0, 6000]);

    const own = await members.paymentsByMemberForAdmin(superadmin, member);
    expect(own.map((p) => [p.label, p.amountPennies])).toEqual([["Membership", 6000]]);
  });

  it("a Dashboard refund that beat the membership payment is on it when it is recorded", async () => {
    await aMember({ subscriptionId: "sub_early" });
    paidBy.set("in_early", "pi_early");
    refundedOn.set("pi_early", 5000);
    await stripe.applySettlement({ kind: "record_refund", paymentIntentId: "pi_early", refundedPennies: 5000, refundId: "re_early" }); // matches nothing
    await stripe.applySettlement(renewal({ subscriptionId: "sub_early", invoiceId: "in_early" }));
    const [row] = await ledger("in_early");
    expect(row).toMatchObject({ status: "refunded", refundAmountPennies: 5000 });
  });

  it("a row recorded with no payment intent gets it on a redelivery, and the refund with it", async () => {
    await aMember({ subscriptionId: "sub_fill" });
    await stripe.applySettlement(renewal({ subscriptionId: "sub_fill", invoiceId: "in_fill" })); // Stripe dark
    expect((await ledger("in_fill"))[0]!.stripePaymentIntentId).toBeNull();
    paidBy.set("in_fill", "pi_fill");
    refundedOn.set("pi_fill", 5000);
    await stripe.applySettlement(renewal({ subscriptionId: "sub_fill", invoiceId: "in_fill" }));
    expect((await ledger("in_fill"))[0]).toMatchObject({ stripePaymentIntentId: "pi_fill", status: "refunded", refundAmountPennies: 5000 });
  });
});
