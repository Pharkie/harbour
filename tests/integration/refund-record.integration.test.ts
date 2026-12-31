import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Harbour's record of a refund must match what Stripe did: no answer is not a
// refusal, a failed write is not a failed refund, and "refund owed" goes only
// when nothing is owed. In either order with `charge.refunded`, delivered twice.

/** Every email handed to SES. */
const sent: { subject: string; text: string }[] = [];
vi.mock("../../src/services/email.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/email.js")>()),
  sendEmail: async (msg: { subject: string; text: string }) => {
    sent.push(msg);
    return { ok: true, id: `ses_${sent.length}` };
  },
}));

/** What the next `refunds.create` calls do before answering; they throw to fail. */
let during: (() => Promise<void>) | null = null;
const calls: { amount: number; metadata: Record<string, string>; key: string }[] = [];
/** The status `refunds.create` answers with. */
let answer: string | undefined;
/** The refunds Stripe lists for the charge. */
let listed: { amount: number; status: string; id?: string; metadata?: Record<string, string>; payment_intent?: string; currency?: string }[] = [];
/** How many `refunds.list` gives at a time; it throws while `listDown`. */
let pageSize = 100;
let listDown = false;
/** What Stripe says is refunded on the charge. */
let refundedOnStripe = 0;
vi.mock("../../src/services/stripe-client.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/stripe-client.js")>()),
  isStripeConfigured: () => true,
  getStripe: () => ({
    paymentIntents: { retrieve: async () => ({ latest_charge: { amount_refunded: refundedOnStripe } }) },
    refunds: {
      create: async (params: { amount: number; metadata: Record<string, string> }, options: { idempotencyKey: string; maxNetworkRetries?: number }) => {
        expect(options.maxNetworkRetries).toBe(0);
        calls.push({ ...params, key: options.idempotencyKey });
        const id = `re_${calls.length}`;
        await during?.();
        return { id, status: answer };
      },
      list: async (params: { starting_after?: string }) => {
        if (listDown) throw Object.assign(new Error("StripeConnectionError"), { type: "StripeConnectionError" });
        const from = params.starting_after ? listed.findIndex((r) => r.id === params.starting_after) + 1 : 0;
        return { data: listed.slice(from, from + pageSize), has_more: from + pageSize < listed.length };
      },
    },
  }),
}));

const stripeError = (type: string) => Object.assign(new Error(type), { type });
const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("the record of a refund (integration)", () => {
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
    during = null;
    calls.length = 0;
    refundedOnStripe = 0;
    sent.length = 0;
    answer = undefined;
    listed = [];
    pageSize = 100;
    listDown = false;
  });

  const paid = async (refundNote: string | null = null) =>
    (await db.insert(schema.contributions).values({ type: "event_ticket", amountPennies: 9000, status: "succeeded", stripePaymentIntentId: "pi_1", refundNote }).returning())[0]!.id;
  const payer = async (id: string) => {
    const [m] = await db.insert(schema.members).values({ email: "pat@example.com", firstName: "Pat", lastName: "Payer" }).returning({ id: schema.members.id });
    await db.update(schema.contributions).set({ memberId: m!.id }).where(eq(schema.contributions.id, id));
  };
  const row = async (id: string) => (await db.select().from(schema.contributions).where(eq(schema.contributions.id, id)))[0]!;
  /** `charge.refunded`, delivered twice. */
  const webhook = async (total: number) => {
    refundedOnStripe = total;
    const event = { kind: "record_refund" as const, paymentIntentId: "pi_1", refundedPennies: total, refundId: null };
    await stripe.applySettlement(event);
    await stripe.applySettlement(event);
  };
  const refused = async () => {
    throw stripeError("StripeInvalidRequestError");
  };
  const silent = async () => {
    throw stripeError("StripeConnectionError");
  };
  const finished = { status: "refunded", refundAmountPennies: 9000, refundNote: null, metadata: {} };

  it("a write that fails after Stripe refunded is not a failed refund, and the event finishes it", async () => {
    const id = await paid();
    await db.execute(sql`create or replace function refund_record_boom() returns trigger language plpgsql as $$ begin raise exception 'boom'; end $$`);
    await db.execute(sql`create trigger refund_record_boom before update on contributions for each row when (new.stripe_refund_id is not null and old.stripe_refund_id is null) execute function refund_record_boom()`);
    try {
      expect(await stripe.refundContribution(id)).toMatchObject({ ok: true, refunded: true });
    } finally {
      await db.execute(sql`drop trigger refund_record_boom on contributions`);
      await db.execute(sql`drop function refund_record_boom()`);
    }
    // Not "Paid" while the answer is nowhere on the row.
    expect(await row(id)).toMatchObject({ status: "succeeded", refundAmountPennies: 9000, refundNote: expect.stringMatching(/^Refund unconfirmed/) });
    await webhook(9000);
    expect(await row(id)).toMatchObject(finished);
  });

  it("a claim reads as unconfirmed while Stripe is asked, and a part made reads as paid again", async () => {
    const id = await paid();
    let asking: string | null = null;
    during = async () => {
      asking = (await row(id)).refundNote;
    };
    await stripe.refundContribution(id, { amountPennies: 3000 });
    expect(asking).toMatch(/^Refund unconfirmed/);
    expect(await row(id)).toMatchObject({ status: "succeeded", refundAmountPennies: 3000, refundNote: null });
  });

  it("no answer keeps the claim, so it is never sent twice, until the event confirms it", async () => {
    const id = await paid();
    await payer(id);
    during = silent;
    expect(await stripe.refundContribution(id)).toMatchObject({ ok: false });
    expect(await row(id)).toMatchObject({ status: "succeeded", refundAmountPennies: 9000, refundNote: expect.stringMatching(/^Refund unconfirmed/) });
    during = null;
    expect(await stripe.refundContribution(id)).toMatchObject({ refunded: false, reason: "already_refunded" });
    expect(calls).toHaveLength(1);
    await webhook(9000);
    expect(await row(id)).toMatchObject(finished);
    // They have not heard the money went back, so they are told, once.
    expect(sent.map((m) => m.subject)).toEqual(["We’ve refunded £90"]);
  });

  it("a 5xx is no answer; a kept earlier note still leaves the payer told of this part", async () => {
    const id = await paid("Refund FAILED — needs manual attention in Stripe. earlier");
    await payer(id);
    during = async () => {
      throw stripeError("StripeAPIError");
    };
    expect(await stripe.refundContribution(id, { amountPennies: 3000 })).toMatchObject({ reason: "unconfirmed" });
    await webhook(3000);
    expect(sent.map((m) => m.subject)).toEqual(["We’ve refunded £30"]);
    expect((await row(id)).refundNote).toMatch(/earlier/);
  });

  it("the event confirms a claim on a charge shared with a gift, leaving the gift alone", async () => {
    const id = await paid();
    await payer(id);
    const [gift] = await db.insert(schema.contributions).values({ type: "donation", amountPennies: 1000, status: "succeeded", stripePaymentIntentId: "pi_1" }).returning();
    during = silent;
    await stripe.refundContribution(id);
    await webhook(9000);
    expect(await row(id)).toMatchObject(finished);
    expect(await row(gift!.id)).toMatchObject({ status: "succeeded", refundAmountPennies: null });
    expect(sent.map((m) => m.subject)).toEqual(["We’ve refunded £90"]);
  });

  it("a confirmation with no refund id writes none, and the audit entry says so", async () => {
    const id = await paid();
    await payer(id);
    during = async () => {
      await webhook(9000);
      await silent();
    };
    await stripe.refundContribution(id);
    expect((await row(id)).stripeRefundId).toBeNull();
    const [entry] = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "payment.refunded"));
    expect(entry!.detail).toMatchObject({ refundId: "Confirmed by Stripe without a refund id" });
    // The cancellation's own email says it: no second one from the event.
    expect(sent).toEqual([]);
  });

  it.each([9000, 3000])("the event arriving before the timeout leaves nothing unconfirmed (%i)", async (part) => {
    const id = await paid();
    during = async () => {
      await webhook(part);
      await silent();
    };
    expect(await stripe.refundContribution(id, { amountPennies: part })).toMatchObject({ ok: true, refunded: true });
    expect(await row(id)).toMatchObject({ refundAmountPennies: part, refundNote: null, metadata: {} });
  });

  it("the event and the reply together count the refund once", async () => {
    const id = await paid();
    let event: Promise<void> | undefined;
    during = async () => {
      event = webhook(9000);
    };
    await Promise.all([stripe.refundContribution(id), webhook(9000)]);
    await event;
    expect(await row(id)).toMatchObject(finished);
  });

  it("a later part keeps 'refund owed' while money may be owed; covering the row clears it", async () => {
    const id = await paid();
    during = refused;
    await stripe.refundContribution(id, { amountPennies: 3000 });
    during = null;
    await stripe.refundContribution(id, { amountPennies: 3000 });
    expect((await row(id)).refundNote).toMatch(/^Refund FAILED/);
    await stripe.refundContribution(id);
    expect(await row(id)).toMatchObject({ ...finished, metadata: { refundReleased: 1 } });
  });

  it("covering the rest does not hide an earlier part Stripe never answered for", async () => {
    const id = await paid();
    during = silent;
    await stripe.refundContribution(id, { amountPennies: 3000 });
    during = null;
    await stripe.refundContribution(id);
    await webhook(6000);
    expect(await row(id)).toMatchObject({ status: "succeeded", refundNote: expect.stringMatching(/^Refund unconfirmed/) });
    await webhook(9000);
    expect(await row(id)).toMatchObject(finished);
  });

  it("a part refunded in the Dashboard leaves 'refund owed'; the whole clears it", async () => {
    const id = await paid("Refund owed — Stripe was not configured when this was cancelled.");
    await webhook(3000);
    expect((await row(id)).refundNote).toMatch(/^Refund owed/);
    await webhook(9000);
    expect(await row(id)).toMatchObject({ status: "refunded", refundNote: null });
  });

  it("a Dashboard refund that arrived while a refused claim was held is still recorded", async () => {
    const id = await paid();
    during = async () => {
      await webhook(9000);
      await refused();
    };
    await stripe.refundContribution(id);
    expect(await row(id)).toMatchObject({ status: "refunded", refundAmountPennies: 9000, refundNote: null });
  });

  /** A `refund.failed` or `refund.updated` delivery, twice. `call` is the
   *  Harbour refund it is about; none is one made in the Dashboard. */
  const refundEvent = async (type: "refund.failed" | "refund.updated", status: string, amount: number, id = "re_1", call?: number) => {
    const object = { id, amount, status, currency: "gbp", payment_intent: "pi_1", metadata: call === undefined ? {} : calls[call]!.metadata, failure_reason: status === "failed" ? "expired_or_canceled_card" : null };
    const plan = stripe.planSettlement({ type, data: { object } } as never);
    await stripe.applySettlement(plan);
    await stripe.applySettlement(plan);
  };
  const owedAgain = { status: "succeeded", refundAmountPennies: null, refundedAt: null, refundNote: expect.stringMatching(/^Refund FAILED/) };
  const audits = async () => (await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "payment.refunded"))).length;

  it("a refund that fails later counts as not refunded, once, and can be made again", async () => {
    const id = await paid();
    await stripe.refundContribution(id);
    await refundEvent("refund.failed", "failed", 9000, "re_1", 0);
    expect(await row(id)).toMatchObject({ ...owedAgain, metadata: { refundOwed: 9000 } });
    // A `charge.refunded` sent before it failed, arriving after.
    await webhook(9000);
    expect(await row(id)).toMatchObject(owedAgain);
    listed = [{ amount: 9000, status: "succeeded" }];
    expect(await stripe.refundContribution(id)).toMatchObject({ ok: true, refunded: true });
    expect(calls[1]!.key).not.toBe(calls[0]!.key);
    expect(await row(id)).toMatchObject({ status: "refunded", refundNote: null });
    expect(sent).toEqual([]);
  });

  it("a refund answered as failed is not recorded as made", async () => {
    const id = await paid();
    answer = "failed";
    expect(await stripe.refundContribution(id)).toMatchObject({ ok: false, reason: "error" });
    await refundEvent("refund.failed", "failed", 9000, "re_1", 0);
    expect(await row(id)).toMatchObject({ ...owedAgain, metadata: { refundOwed: 9000, refundReleased: 1 } });
    expect(await audits()).toBe(0);
  });

  it("a pending refund is unconfirmed until it goes through, whatever charge.refunded says", async () => {
    const id = await paid();
    await payer(id);
    answer = "pending";
    expect(await stripe.refundContribution(id)).toMatchObject({ ok: false, reason: "unconfirmed" });
    await webhook(9000);
    expect(await row(id)).toMatchObject({ status: "succeeded", refundNote: expect.stringMatching(/^Refund unconfirmed/) });
    expect(sent).toEqual([]);
    await refundEvent("refund.updated", "succeeded", 9000, "re_1", 0);
    expect(await row(id)).toMatchObject({ status: "refunded", refundNote: null });
    expect(sent.map((m) => m.subject)).toEqual(["We’ve refunded £90"]);
    expect(await audits()).toBe(1);
  });

  it("a pending refund that fails is released, and a late success changes nothing", async () => {
    const id = await paid();
    answer = "pending";
    await stripe.refundContribution(id);
    await refundEvent("refund.failed", "failed", 9000, "re_1", 0);
    await refundEvent("refund.updated", "succeeded", 9000, "re_1", 0);
    await webhook(9000);
    expect(await row(id)).toMatchObject({ ...owedAgain, metadata: { refundOwed: 9000 } });
  });

  it.each([undefined, "pending"])("a failure that arrives before the reply (%s) is not overwritten by it", async (status) => {
    const id = await paid();
    answer = status;
    during = () => refundEvent("refund.failed", "failed", 9000, "re_1", 0);
    expect(await stripe.refundContribution(id)).toMatchObject({ ok: false, reason: "error" });
    expect(await row(id)).toMatchObject(owedAgain);
    expect(await audits()).toBe(0);
  });

  it("a success that arrives before a 'pending' reply stands", async () => {
    const id = await paid();
    answer = "pending";
    during = async () => {
      refundedOnStripe = 9000;
      await refundEvent("refund.updated", "succeeded", 9000, "re_1", 0);
    };
    expect(await stripe.refundContribution(id)).toMatchObject({ ok: true, refunded: true });
    expect(await row(id)).toMatchObject({ status: "refunded", refundNote: null });
  });

  it("a Dashboard refund that fails takes back what was recorded of it, and no more", async () => {
    const id = await paid();
    await stripe.refundContribution(id, { amountPennies: 3000 });
    listed = [{ amount: 3000, status: "succeeded" }, { amount: 2000, status: "failed" }];
    await webhook(5000);
    await refundEvent("refund.failed", "failed", 2000, "re_dash");
    expect(await row(id)).toMatchObject({ refundAmountPennies: 3000, refundNote: expect.stringMatching(/^Refund FAILED/) });
  });

  it("a Dashboard refund that fails before it is recorded leaves Harbour's own refund alone", async () => {
    const id = await paid();
    await stripe.refundContribution(id, { amountPennies: 3000 });
    listed = [{ amount: 3000, status: "succeeded" }, { amount: 2000, status: "failed" }];
    await refundEvent("refund.failed", "failed", 2000, "re_dash");
    await webhook(5000);
    expect(await row(id)).toMatchObject({ refundAmountPennies: 3000, metadata: { refundOwed: 2000 } });
  });

  it("'refund owed' goes once Dashboard refunds cover what is owed, not before", async () => {
    const id = await paid();
    during = refused;
    await stripe.refundContribution(id, { amountPennies: 3000 });
    await webhook(2000);
    expect((await row(id)).refundNote).toMatch(/^Refund FAILED/);
    await webhook(3000);
    expect(await row(id)).toMatchObject({ status: "succeeded", refundNote: null, metadata: { refundReleased: 1 } });
  });

  it("two parts at once, the first refused and the second the full one: still owed, and no key replayed", async () => {
    const id = await paid();
    await db.update(schema.contributions).set({ amountPennies: 6000 }).where(eq(schema.contributions.id, id));
    let second: Promise<unknown> | undefined;
    let answerSecond = () => {};
    const held = new Promise<void>((resolve) => (answerSecond = resolve));
    // The first is refused while the second is with Stripe, then the second answers.
    during = async () => {
      if (calls.length === 2) return held;
      second = stripe.refundContribution(id, { amountPennies: 3000 });
      await vi.waitFor(() => expect(calls).toHaveLength(2));
      await refused();
    };
    await stripe.refundContribution(id, { amountPennies: 3000 });
    answerSecond();
    await second;
    during = null;
    // Half has gone back: the row is not refunded, and stays on the office's list.
    expect(await row(id)).toMatchObject({ status: "succeeded", refundAmountPennies: 3000, refundNote: expect.stringMatching(/^Refund FAILED/) });
    await stripe.refundContribution(id, { amountPennies: 3000 });
    expect(new Set(calls.map((c) => c.key)).size).toBe(3);
    expect(await row(id)).toMatchObject({ status: "refunded", refundAmountPennies: 6000, refundNote: null });
  });

  it("an earlier part failing while the last is in flight does not leave the row refunded", async () => {
    const id = await paid();
    await stripe.refundContribution(id, { amountPennies: 3000 });
    during = () => refundEvent("refund.failed", "failed", 3000, "re_1", 0);
    await stripe.refundContribution(id);
    expect(await row(id)).toMatchObject({ status: "succeeded", refundAmountPennies: 6000, refundNote: expect.stringMatching(/^Refund FAILED/) });
  });

  it("two pending, one goes and one fails: the payer of the one that went is told", async () => {
    const id = await paid();
    await payer(id);
    answer = "pending";
    await stripe.refundContribution(id, { amountPennies: 3000 });
    await stripe.refundContribution(id, { amountPennies: 3000 });
    refundedOnStripe = 6000;
    await refundEvent("refund.updated", "succeeded", 3000, "re_1", 0);
    listed = [{ amount: 3000, status: "succeeded" }, { amount: 3000, status: "failed" }];
    await refundEvent("refund.failed", "failed", 3000, "re_2", 1);
    expect(await row(id)).toMatchObject({ refundAmountPennies: 3000, refundNote: expect.stringMatching(/^Refund FAILED/) });
    expect(sent.map((m) => m.subject)).toEqual(["We’ve refunded £30"]);
  });

  it("a refused refund is retried under a new key, not Stripe's cached refusal", async () => {
    const id = await paid();
    during = refused;
    await stripe.refundContribution(id);
    during = null;
    await stripe.refundContribution(id);
    expect(calls[1]!.key).not.toBe(calls[0]!.key);
  });

  it("a claim with no answer is still never sent again", async () => {
    const id = await paid();
    during = silent;
    await stripe.refundContribution(id);
    during = null;
    await stripe.refundContribution(id);
    expect(calls).toHaveLength(1);
  });

  // ── A refund whose event never came (refund-sweep.ts) ─────────────────────
  const daysOn = (n: number) => new Date(Date.now() + n * 86_400_000);
  const sweep = async (days: number) => (await import("../../src/services/refund-sweep.js")).sweepWaitingRefunds(daysOn(days));
  /** A refund as Stripe lists it, for the `n`th `refunds.create`. */
  const held = (n: number, status = "succeeded") => ({ id: `re_${n}`, status, amount: calls[n - 1]!.amount, metadata: calls[n - 1]!.metadata, payment_intent: "pi_1", currency: "gbp" });

  it("the nightly job reads a pending refund whose event was missed, and finishes it", async () => {
    const id = await paid();
    await payer(id);
    answer = "pending";
    await stripe.refundContribution(id);
    refundedOnStripe = 9000;
    listed = [held(1)];
    const { dailyHousekeeping } = await import("../../src/services/jobs.js");
    await dailyHousekeeping(new Date());
    expect((await row(id)).refundNote).toMatch(/^Refund unconfirmed/);
    await dailyHousekeeping(daysOn(2));
    expect(await row(id)).toMatchObject({ status: "refunded", refundNote: null });
    expect(sent.map((m) => m.subject)).toEqual(["We’ve refunded £90"]);
    await dailyHousekeeping(daysOn(3));
    expect(sent).toHaveLength(1);
    expect(await audits()).toBe(1);
  });

  it("a pending refund that failed with no event is read as failed and owed", async () => {
    const id = await paid();
    answer = "pending";
    await stripe.refundContribution(id);
    listed = [held(1, "failed")];
    await sweep(2);
    expect(await row(id)).toMatchObject({ ...owedAgain, metadata: { refundOwed: 9000 } });
  });

  it("no answer from Stripe changes nothing and fails the job", async () => {
    const id = await paid();
    during = silent;
    await stripe.refundContribution(id);
    const before = await row(id);
    listDown = true;
    await expect(sweep(5)).rejects.toThrow(/pi_1/);
    expect(await row(id)).toEqual(before);
  });

  it("a claim Stripe never received reads as failed and owed, and stops blocking the one it did", async () => {
    const id = await paid();
    during = silent;
    await stripe.refundContribution(id, { amountPennies: 3000 });
    await stripe.refundContribution(id, { amountPennies: 2000 });
    // Stripe holds the second only, on a later page than a Dashboard refund of £1.
    listed = [{ id: "re_dash", amount: 100, status: "succeeded" }, held(2)];
    pageSize = 1;
    refundedOnStripe = 2100;
    await sweep(2);
    expect(await row(id)).toMatchObject({ refundAmountPennies: 5000, refundNote: expect.stringMatching(/^Refund unconfirmed/) });
    await sweep(4);
    expect(await row(id)).toMatchObject({ status: "succeeded", refundAmountPennies: 2100, refundNote: expect.stringMatching(/^Refund FAILED/), metadata: { refundOwed: 2900, refundReleased: 1 } });
    expect((await row(id)).metadata).not.toHaveProperty("refundUnconfirmed");
    await sweep(6);
    expect((await row(id)).refundAmountPennies).toBe(2100);
  });

  it("a claim with no time kept is timed when first met, and released 72 hours after that", async () => {
    const id = await paid();
    during = silent;
    await stripe.refundContribution(id);
    await db.execute(sql`update contributions set metadata = metadata - 'refundClaimedAt'`);
    const waiting = { refundAmountPennies: 9000, refundNote: expect.stringMatching(/^Refund unconfirmed/) };
    await sweep(30);
    expect(await row(id)).toMatchObject(waiting);
    await sweep(32);
    expect(await row(id)).toMatchObject(waiting);
    await sweep(34);
    expect(await row(id)).toMatchObject(owedAgain);
  });

  it("a refund pending at Stripe whose reply was lost is left until it is final", async () => {
    const id = await paid();
    during = silent;
    await stripe.refundContribution(id);
    listed = [held(1, "pending")];
    refundedOnStripe = 9000;
    await sweep(5);
    expect(await row(id)).toMatchObject({ status: "succeeded", refundNote: expect.stringMatching(/^Refund unconfirmed/) });
  });

  it("a Dashboard refund that comes back to an earlier total is still told to the payer", async () => {
    const id = await paid();
    await payer(id);
    await webhook(3000);
    await refundEvent("refund.failed", "failed", 3000, "re_dash");
    listed = [{ amount: 3000, status: "succeeded" }];
    await webhook(3000);
    expect(sent.map((m) => m.subject)).toEqual(["We’ve refunded £30", "We’ve refunded £30"]);
  });

  it("a part recorded as made that later failed with no event is released, and its sibling confirmed", async () => {
    const id = await paid();
    await payer(id);
    await stripe.refundContribution(id, { amountPennies: 3000 });
    during = silent;
    await stripe.refundContribution(id, { amountPennies: 3000 });
    listed = [held(1, "failed"), held(2)];
    refundedOnStripe = 3000;
    await sweep(2);
    expect(await row(id)).toMatchObject({ status: "succeeded", refundAmountPennies: 3000, refundNote: expect.stringMatching(/^Refund FAILED/) });
    expect((await row(id)).metadata).not.toHaveProperty("refundUnconfirmed");
    expect(sent.map((m) => m.subject)).toEqual(["We’ve refunded £30"]);
  });

  it("failed refunds are applied before succeeded ones, so the payer is told only of money that went", async () => {
    const id = await paid();
    await payer(id);
    during = silent;
    await stripe.refundContribution(id, { amountPennies: 3000 });
    await stripe.refundContribution(id, { amountPennies: 2000 });
    // The £20 failed and the office made it from the Dashboard instead.
    listed = [held(1), held(2, "failed"), { id: "re_dash", amount: 2000, status: "succeeded" }];
    refundedOnStripe = 5000;
    await sweep(2);
    expect(sent.map((m) => m.subject)).toEqual(["We’ve refunded £50"]);
  });

  it("a confirmation that brings a total round again after a failure is still told to the payer", async () => {
    const id = await paid();
    await payer(id);
    await webhook(3000);
    await refundEvent("refund.failed", "failed", 3000, "re_dash");
    during = silent;
    await stripe.refundContribution(id, { amountPennies: 3000 });
    listed = [{ amount: 3000, status: "succeeded" }];
    await webhook(3000);
    expect(sent.map((m) => m.subject)).toEqual(["We’ve refunded £30", "We’ve refunded £30"]);
  });
});
