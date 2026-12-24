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
const calls: { amount: number }[] = [];
/** What Stripe says is refunded on the charge. */
let refundedOnStripe = 0;
vi.mock("../../src/services/stripe-client.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/stripe-client.js")>()),
  isStripeConfigured: () => true,
  getStripe: () => ({
    paymentIntents: { retrieve: async () => ({ latest_charge: { amount_refunded: refundedOnStripe } }) },
    refunds: {
      create: async (params: { amount: number }) => {
        calls.push(params);
        await during?.();
        return { id: `re_${calls.length}` };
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
    expect(await row(id)).toMatchObject({ status: "succeeded", refundAmountPennies: 9000, refundNote: null });
    await webhook(9000);
    expect(await row(id)).toMatchObject(finished);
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
    expect(await row(id)).toMatchObject(finished);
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
});
