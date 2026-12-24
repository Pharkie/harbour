import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// `payment.refunded` is recorded inside `refundContribution`, the chokepoint
// every refund passes through. Without it the Activity rail's Payments filter
// reads zero while looking exactly like a filter that has found nothing.
//
// 🛑 THIS TEST READS THE AUDIT ROW BACK, and that is the whole point of it.
// `recordAudit` swallows its own errors by design, so a test that only asserts
// the refund behaved would pass just as happily against a trail that writes
// nothing. The same shape catches an `audit_log.subject_id` FK violation.
//
// Reaching the success path at all needs Stripe to look configured, which it
// never is in tests: the key is read into a module-level const at import, so the
// env is stubbed BEFORE the service is imported, and the SDK itself is faked so
// no test can ever move real money.
//
// 🛑 AND THE FAKE HAS TO BE ABLE TO REFUSE, or `refundContribution`'s catch —
// the branch that RELEASES the once-only claim on `refunded_at` — never runs.
// See the "Stripe refuses" group at the foot of this file.
/** Set to make the next `refunds.create` throw. Stripe refusing is not exotic:
 *  a disputed charge, an insufficient balance, or a refund already issued in the
 *  Dashboard all land here. */
let refundRefusal: Error | null = null;
/** Every `refunds.create` that was actually attempted, so a test can prove the
 *  guards stopped one before it reached Stripe. */
const refundAttempts: { params: unknown; opts: unknown }[] = [];

vi.mock("stripe", () => {
  class FakeStripe {
    refunds = {
      create: async (params: unknown, opts: unknown) => {
        refundAttempts.push({ params, opts });
        if (refundRefusal) throw refundRefusal;
        return { id: "re_fake_123", amount: 4500 };
      },
    };
  }
  return { default: FakeStripe };
});

describe.skipIf(!hasDb)("refund audit trail (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let stripe: typeof import("../../src/services/stripe.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const staff = { id: "00000000-0000-0000-0000-0000000000c1", role: "superadmin" as const };

  beforeAll(async () => {
    // Stubbed (not assigned) so it is unwound afterwards — process.env is
    // process-wide, and a leak would flip `isStripeConfigured()` for whichever
    // file ran next in the same worker.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    stripe = await import("../../src/services/stripe.js");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });
  beforeEach(async () => {
    await resetDb();
    refundRefusal = null;
    refundAttempts.length = 0;
    // The actor must be a real member row: `audit_log.actor_id` is a foreign key.
    await db.insert(schema.members).values({ id: staff.id, email: `staff-${Date.now()}@ex.com`, firstName: "Staff", lastName: "Member" });
  });

  /** A settled £45 card payment belonging to `memberId` (null = a non-member). */
  async function paidContribution(memberId: string | null) {
    const [c] = await db
      .insert(schema.contributions)
      .values({ type: "event_ticket", amountPennies: 4500, status: "succeeded", stripePaymentIntentId: `pi_${Date.now()}`, memberId })
      .returning({ id: schema.contributions.id });
    return c!.id;
  }

  const auditRows = async () => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "payment.refunded"));

  it("records a refund that actually moved money, naming who and how much", async () => {
    const [m] = await db.insert(schema.members).values({ email: `payer-${Date.now()}@ex.com`, firstName: "Pat", lastName: "Payer" }).returning({ id: schema.members.id });
    const id = await paidContribution(m!.id);

    const res = await stripe.refundContribution(id, { note: "Event cancelled: the venue flooded.", actor: staff });
    expect(res.ok && res.refunded).toBe(true);

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    const entry = rows[0]!;
    // The subject of a refund genuinely IS a member, so unlike the event verbs
    // this one sets subjectId — and contributions.member_id is itself an FK to
    // members, so the value is guaranteed to satisfy audit_log's.
    expect(entry.subjectId).toBe(m!.id);
    expect(entry.subjectLabel).toBe("Pat Payer");
    expect(entry.actorLabel).toBe("Staff Member");
    // The amount reads as money, and the reason says what it was for.
    expect(entry.detail).toMatchObject({ amount: "£45", what: "event_ticket", reason: "Event cancelled: the venue flooded." });
  });

  it("leaves the subject null for a non-member's refund rather than inventing one", async () => {
    const id = await paidContribution(null);
    expect((await stripe.refundContribution(id, { actor: staff })).ok).toBe(true);

    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    // A non-member can buy a ticket, and "null for collection-wide actions" is
    // what that column already means. Inventing a subject would be worse.
    expect(rows[0]!.subjectId).toBeNull();
    expect(rows[0]!.subjectLabel).toBeNull();
  });

  it("records nothing when no money moved", async () => {
    // A free ticket, and an already-refunded row. Both return ok, neither is a
    // refund — filing them as one would make the trail claim money moved when
    // it did not, which is worse than the silence this change removed.
    const [free] = await db.insert(schema.contributions).values({ type: "event_ticket", amountPennies: 0, status: "succeeded" }).returning({ id: schema.contributions.id });
    await stripe.refundContribution(free!.id, { actor: staff });

    const [done] = await db
      .insert(schema.contributions)
      .values({ type: "event_ticket", amountPennies: 4500, status: "succeeded", stripePaymentIntentId: "pi_done", refundedAt: new Date(), stripeRefundId: "re_already" })
      .returning({ id: schema.contributions.id });
    await stripe.refundContribution(done!.id, { actor: staff });

    expect(await auditRows()).toHaveLength(0);
  });

  it("never records the same refund twice, however often it is retried", async () => {
    const id = await paidContribution(null);
    await stripe.refundContribution(id, { actor: staff });
    await stripe.refundContribution(id, { actor: staff });
    await stripe.refundContribution(id, { actor: staff });
    // The once-only claim on refunded_at stops the second and third before they
    // reach Stripe, so the trail must show one refund, not three.
    expect(await auditRows()).toHaveLength(1);
  });

  it("is reachable through the Payments filter", async () => {
    const id = await paidContribution(null);
    await stripe.refundContribution(id, { actor: staff });
    const audit = await import("../../src/services/audit.js");
    const page = await audit.auditPage(staff, { kinds: ["payments"] });
    expect(page.entries.map((e) => e.action)).toContain("payment.refunded");
  });

  // ── when Stripe refuses ────────────────────────────────────────────────────
  //
  // 🛑 THE CLAIM IS TAKEN BEFORE STRIPE IS CALLED, so the failure path has to
  // GIVE IT BACK. `refundContribution` writes `refunded_at` first — that
  // conditional UPDATE is guard 1 of three against a double refund — and only
  // then asks Stripe. If Stripe says no and the claim stays, the row reads
  // exactly like a completed refund: `refunded_at` set, and the office has no
  // reason to look at it again. The money never left, and nobody finds out
  // until the person who cancelled asks where it is.
  //
  // The assertion that would actually catch a regression is the NEGATIVE one:
  // no `payment.refunded` row. A trail that files a refund which did not
  // happen is worse than silence.
  describe("Stripe refuses the refund", () => {
    const refusal = () => Object.assign(new Error("Charge ch_123 has already been refunded."), { type: "StripeInvalidRequestError", code: "charge_already_refunded" });

    it("releases the claim, so the row does not sit there looking refunded", async () => {
      const id = await paidContribution(null);
      refundRefusal = refusal();

      const res = await stripe.refundContribution(id, { note: "Event cancelled: the venue flooded.", actor: staff });
      expect(res).toEqual({ ok: false, reason: "error", detail: "Charge ch_123 has already been refunded." });

      const [row] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, id));
      // Guard 1 handed back. Without this a retry — the office pressing Cancel
      // again after chasing it — would find `refunded_at` set and answer
      // "already refunded", which is the one answer that closes the matter.
      expect(row!.refundedAt).toBeNull();
      // And the row is untouched otherwise: still a settled payment, no refund id,
      // no `refunded` status claiming money went back.
      expect(row!.status).toBe("succeeded");
      expect(row!.stripeRefundId).toBeNull();
      expect(row!.refundAmountPennies).toBeNull();
    });

    it("names the reason in the note, addressed to whoever has to fix it", async () => {
      const id = await paidContribution(null);
      refundRefusal = refusal();
      await stripe.refundContribution(id, { actor: staff });

      const [row] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, id));
      // The note replaces the caller's own — "Event cancelled: …" is why the
      // refund was asked for, and it is not the useful fact. What the office
      // needs is that this one needs a human, and Stripe's own words for why.
      expect(row!.refundNote).toContain("Refund FAILED — needs manual attention in Stripe.");
      expect(row!.refundNote).toContain("Charge ch_123 has already been refunded.");
      // Capped, because `refund_note` is a bounded column and a Stripe message can
      // be long — a refusal must not itself fail on a length constraint.
      expect(row!.refundNote!.length).toBeLessThanOrEqual(500);
    });

    it("files NO payment.refunded entry, because no money moved", async () => {
      const [m] = await db.insert(schema.members).values({ email: `payer-${Date.now()}@ex.com`, firstName: "Pat", lastName: "Payer" }).returning({ id: schema.members.id });
      refundRefusal = refusal();
      await stripe.refundContribution(await paidContribution(m!.id), { actor: staff });
      expect(await auditRows()).toHaveLength(0);
    });

    it("a very long Stripe message is truncated rather than rejected by the column", async () => {
      const id = await paidContribution(null);
      refundRefusal = Object.assign(new Error("x".repeat(2000)), { type: "StripeInvalidRequestError" });
      const res = await stripe.refundContribution(id, { actor: staff });
      expect(res.ok).toBe(false);
      const [row] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, id));
      expect(row!.refundNote).toHaveLength(500);
      expect(row!.refundedAt, "the claim is still released").toBeNull();
    });

    it("the released row can be refunded again once Stripe is willing", async () => {
      // The whole point of releasing the claim. A refusal that was transient —
      // an insufficient balance on the Stripe account, cleared by the next
      // payout — has to leave the refund possible, and the idempotency key means
      // a genuine double is still refused by Stripe rather than by us.
      const id = await paidContribution(null);
      refundRefusal = Object.assign(new Error("Insufficient funds in your Stripe balance."), { type: "StripeInvalidRequestError" });
      expect((await stripe.refundContribution(id, { actor: staff })).ok).toBe(false);

      refundRefusal = null;
      const second = await stripe.refundContribution(id, { actor: staff });
      expect(second).toMatchObject({ ok: true, refunded: true, refundId: "re_fake_123" });
      expect(await auditRows(), "one refund, filed once").toHaveLength(1);

      const [row] = await db.select().from(schema.contributions).where(eq(schema.contributions.id, id));
      expect(row!.status).toBe("refunded");
      // 🛑 THE SAME IDEMPOTENCY KEY BOTH TIMES — guard 2. Derived from the
      // contribution id, so a released-then-retried refund is the same request to
      // Stripe as the first attempt, and a race that slipped past the claim gets
      // the original refund back rather than a second one.
      expect(refundAttempts).toHaveLength(2);
      expect(refundAttempts[0]!.opts).toEqual({ idempotencyKey: `harbour-refund-${id}` });
      expect(refundAttempts[1]!.opts).toEqual(refundAttempts[0]!.opts);
    });
  });
});
