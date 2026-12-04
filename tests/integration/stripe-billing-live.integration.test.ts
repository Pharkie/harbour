import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// 🛑 BILLING SELF-SERVICE: WHAT A MEMBER CAN DO TO THEIR OWN SUBSCRIPTION.
//
// Four things: the Billing Portal session, turning auto-renewal off and back
// on, the account page's own wrapper round the portal, and the card capture
// that fills the payment line on the dashboard.
//
// 🛑 `captureSubscriptionCard` IS THE SHARP ONE. Its guard is passed
// incidentally by every renewal test in the repo, but a fake that returns a
// subscription with no `default_payment_method` takes the early return every
// time, so nothing else asserts that `card_brand` / `card_last4` are written
// at all. The account dashboard's payment line and `awaitsCard` both read
// them.
//
// Everything here is faked. `subscriptions.update` records its argument, because
// on this path the argument IS the behaviour: `cancel_at_period_end` is the
// difference between a membership that ends when the member asked and one that
// ends today, taking months they have already paid for.
class FakeStripeError extends Error {
  code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

type Update = { id: string; params: Record<string, unknown> };
const updates: Update[] = [];
const portalSessions: { customer?: string; return_url?: string }[] = [];
/** What Stripe is holding, and what card (if any) is on each subscription. */
const subs = new Map<string, { status: string; card?: { brand: string; last4: string; exp_month?: number; exp_year?: number } }>();
/** Ids whose `update` should be refused, and with what. Stripe having a bad night. */
const updateRefusedWith = new Map<string, Error>();
/** Set to refuse the next portal creation — a customer Stripe has never heard of. */
let portalRefusal: Error | null = null;

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: FakeStripeError };
    checkout = { sessions: { create: async () => ({ id: "cs_fake", url: "https://checkout.stripe.test/s" }) } };
    billingPortal = {
      sessions: {
        create: async (params: { customer?: string; return_url?: string }) => {
          if (portalRefusal) throw portalRefusal;
          portalSessions.push(params);
          return { id: "bps_fake", url: `https://billing.stripe.test/${params.customer}` };
        },
      },
    };
    subscriptions = {
      retrieve: async (id: string, opts?: { expand?: string[] }) => {
        const s = subs.get(id);
        if (!s) throw new FakeStripeError(`No such subscription: ${id}`, "resource_missing");
        return {
          id,
          status: s.status,
          items: { data: [{ id: "si_1", price: { id: "price_uk" } }] },
          // Stripe only returns the object when it was asked to expand it; a bare
          // retrieve gives the id string. The service passes
          // `expand: ["default_payment_method"]`, and honouring that here is what
          // makes the capture test a test of the service's request rather than of
          // a fake that always answers.
          default_payment_method: s.card && opts?.expand?.includes("default_payment_method") ? { id: "pm_1", card: s.card } : (s.card ? "pm_1" : null),
        };
      },
      update: async (id: string, params: Record<string, unknown>) => {
        const refusal = updateRefusedWith.get(id);
        if (refusal) throw refusal;
        updates.push({ id, params });
        return { id };
      },
      cancel: async (id: string) => {
        subs.set(id, { status: "canceled" });
        return { id, status: "canceled" };
      },
    };
  }
  return { default: FakeStripe };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("billing self-service with Stripe live (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let membership: typeof import("../../src/services/membership.js");
  let tierId: string;
  let n = 0;

  beforeAll(async () => {
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    stripe = await import("../../src/services/stripe.js");
    membership = await import("../../src/services/membership.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    updates.length = 0;
    portalSessions.length = 0;
    subs.clear();
    updateRefusedWith.clear();
    portalRefusal = null;
    const [t] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk" })
      .returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
  });

  /** A member with an active auto-renewing membership on a live subscription. */
  async function payingMember(opts: { customerId?: string | null; subscriptionId?: string | null } = {}) {
    const subscriptionId = opts.subscriptionId === undefined ? `sub_${n}` : opts.subscriptionId;
    const [m] = await db
      .insert(schema.members)
      .values({
        email: `member-${n++}@example.org`,
        firstName: "Paying",
        lastName: "Member",
        ...(opts.customerId === undefined ? { stripeCustomerId: `cus_${n}` } : opts.customerId ? { stripeCustomerId: opts.customerId } : {}),
      })
      .returning({ id: schema.members.id, customer: schema.members.stripeCustomerId });
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId,
      status: "active",
      renewalType: "auto",
      stripeSubscriptionId: subscriptionId,
      startedAt: new Date(Date.now() - 30 * 86_400_000),
      currentPeriodEnd: new Date(Date.now() + 335 * 86_400_000),
    });
    if (subscriptionId) subs.set(subscriptionId, { status: "active" });
    return { ...m!, subscriptionId };
  }

  // ── the Billing Portal ─────────────────────────────────────────────────────

  describe("createBillingPortalSession", () => {
    it("asks Stripe for a portal session on the customer, and returns where to send them", async () => {
      const res = await stripe.createBillingPortalSession("cus_abc", "https://harbour.test/account");
      expect(res).toEqual({ ok: true, url: "https://billing.stripe.test/cus_abc" });
      // 🛑 THE RETURN URL IS THE HALF THAT IS EASY TO DROP. Without it the member
      // finishes updating their card on Stripe's page and is left there, with no
      // way back to Harbour and no confirmation that anything happened.
      expect(portalSessions[0]).toEqual({ customer: "cus_abc", return_url: "https://harbour.test/account" });
    });
  });

  describe("ownBillingPortalUrl — the account page's own wrapper", () => {
    it("hands a signed-in member with a Stripe customer straight to the portal", async () => {
      const m = await payingMember({ customerId: "cus_owner" });
      const url = await membership.ownBillingPortalUrl({ id: m.id, role: "member" }, "https://harbour.test/account");
      expect(url).toBe("https://billing.stripe.test/cus_owner");
    });

    it("returns null — not a throw, and not somebody else's portal — when there is no customer", async () => {
      // 🛑 THIS IS GAP A'S SYMPTOM, PINNED SO THE FIX IS VISIBLE WHEN IT LANDS.
      // `members.stripe_customer_id` is written in exactly one place — a completed
      // subscription Checkout — so every member imported from WordPress has none,
      // and they are precisely the population the welcome journey's card step
      // targets. With keys LIVE this still answers null. The capability and the
      // decision behind it are gap A and belong to another branch; what belongs
      // here is the fact, stated so a change to it cannot pass unnoticed.
      const m = await payingMember({ customerId: null });
      expect(await membership.ownBillingPortalUrl({ id: m.id, role: "member" }, "https://harbour.test/account")).toBeNull();
      expect(portalSessions, "and Stripe was never asked").toHaveLength(0);
    });

    it("refuses a signed-out caller before touching the database", async () => {
      expect(await membership.ownBillingPortalUrl(null, "https://harbour.test/account")).toBeNull();
      expect(portalSessions).toHaveLength(0);
    });

    it("🛑 answers null when STRIPE refuses, instead of throwing a 500 at the member", async () => {
      // `createBillingPortalSession` has no catch of its own, so
      // `ownBillingPortalUrl` must turn a Stripe error into a missing URL rather
      // than throw it past both callers' `if (!url)` fallback and into an error
      // page. Both routes are written for that: `/api/account/billing-portal` and
      // `/api/welcome/card` say in their own comments that they "bounce back with
      // a flash rather than erroring".
      //
      // The refusal below is the realistic one rather than an invented outage: a
      // `stripe_customer_id` belongs to ONE Stripe mode, so every customer the
      // test-mode beta creates is `resource_missing` to a live key and vice
      // versa. Putting test keys on the beta manufactures this population, and
      // switching to live keys manufactures it again.
      const m = await payingMember({ customerId: "cus_from_the_other_mode" });
      portalRefusal = new FakeStripeError("No such customer: cus_from_the_other_mode", "resource_missing");
      await expect(membership.ownBillingPortalUrl({ id: m.id, role: "member" }, "https://harbour.test/account")).resolves.toBeNull();
    });
  });

  // ── auto-renewal ───────────────────────────────────────────────────────────

  describe("setSubscriptionAutoRenew", () => {
    it("cancels at the PERIOD END rather than today when renewal is turned off", async () => {
      // 🛑 THE MEMBER'S MONEY IS IN THIS ONE PARAMETER. `cancel_at_period_end`
      // leaves the subscription live until the year they paid for runs out;
      // cancelling outright would take the remaining months from somebody who
      // ticked a box in month two of twelve.
      subs.set("sub_live", { status: "active" });
      expect(await stripe.setSubscriptionAutoRenew("sub_live", false)).toBe(true);
      expect(updates).toEqual([{ id: "sub_live", params: { cancel_at_period_end: true } }]);
    });

    it("turns renewal back on by clearing the same flag", async () => {
      subs.set("sub_live", { status: "active" });
      expect(await stripe.setSubscriptionAutoRenew("sub_live", true)).toBe(true);
      expect(updates).toEqual([{ id: "sub_live", params: { cancel_at_period_end: false } }]);
    });

    it("swallows a Stripe refusal and answers false, rather than throwing", async () => {
      // The catch that returns false rather than throwing: a Stripe outage must
      // not throw an exception up into the account page. `false` is "Stripe was
      // not told", and the caller then writes nothing (`switchAutoRenewal`).
      updateRefusedWith.set("sub_angry", new FakeStripeError("Stripe is having a bad night", "api_error"));
      await expect(stripe.setSubscriptionAutoRenew("sub_angry", false)).resolves.toBe(false);
    });

    it("answers false while dormant, without inventing a Stripe call", async () => {
      // The dormant module, so the guard is exercised as itself rather than by
      // deleting the fake. Reset afterwards: the rest of the file needs the key.
      vi.resetModules();
      vi.stubEnv("STRIPE_SECRET_KEY", "");
      const dormant = await import("../../src/services/stripe.js");
      expect(await dormant.setSubscriptionAutoRenew("sub_live", false)).toBe(false);
      expect(await dormant.createBillingPortalSession("cus_abc", "https://harbour.test/account")).toEqual({ ok: false, reason: "not_configured" });
      expect(updates, "nothing reached Stripe").toHaveLength(0);

      vi.resetModules();
      vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
      stripe = await import("../../src/services/stripe.js");
      membership = await import("../../src/services/membership.js");
    });
  });

  describe("the member's own switch reaches Stripe", () => {
    it("turning auto-renewal off tells Stripe AND dates the local row", async () => {
      const m = await payingMember();
      const res = await membership.setOwnAutoRenewal({ id: m.id, role: "member" }, false);
      expect(res.ok).toBe(true);
      expect(updates).toEqual([{ id: m.subscriptionId, params: { cancel_at_period_end: true } }]);

      const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m.id));
      // 🛑 BOTH HALVES, because either alone is a lie. `cancelAt` with no Stripe
      // call means the site says the membership ends and Stripe keeps billing;
      // the Stripe call with no `cancelAt` means the money stops and the site
      // still promises a renewal.
      expect(row!.cancelAt).not.toBeNull();
      expect(row!.status, "still active — they keep the year they paid for").toBe("active");
    });

    it("turning it back on clears the end date and tells Stripe to keep going", async () => {
      const m = await payingMember();
      await membership.setOwnAutoRenewal({ id: m.id, role: "member" }, false);
      updates.length = 0;
      const res = await membership.setOwnAutoRenewal({ id: m.id, role: "member" }, true);
      expect(res.ok).toBe(true);
      expect(updates).toEqual([{ id: m.subscriptionId, params: { cancel_at_period_end: false } }]);
      const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m.id));
      expect(row!.cancelAt).toBeNull();
    });
  });

  // 🛑 A REFUSAL CHANGES NOTHING. An end date Stripe doesn't have makes the
  // account page say "won't renew" while Stripe goes on charging, so the row
  // stays as Stripe has it, and the page says which way it still is.
  describe("the member's own switch, when Stripe refuses", () => {
    const accountPost = async (memberId: string, action: "pause-renewal" | "resume-renewal") => {
      const route = await import("../../src/pages/api/account/membership.js");
      const form = new FormData();
      form.set("action", action);
      const res = await route.POST({
        request: new Request("http://localhost/api/account/membership", { method: "POST", body: form }),
        locals: { actor: { id: memberId, role: "member" } },
        redirect: (to: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location: to } }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
      } as any);
      return res.headers.get("location");
    };
    const rowOf = async (memberId: string) => {
      const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, memberId));
      return { status: row!.status, cancelAt: row!.cancelAt?.toISOString() ?? null };
    };

    it("turning it off writes no end date, and the page says it is still on", async () => {
      const m = await payingMember();
      updateRefusedWith.set(m.subscriptionId!, new FakeStripeError("Stripe is having a bad night", "api_error"));
      expect(await membership.setOwnAutoRenewal({ id: m.id, role: "member" }, false)).toEqual({ ok: false, reason: "stripe_refused" });
      expect(await rowOf(m.id)).toEqual({ status: "active", cancelAt: null });
      expect(await accountPost(m.id, "pause-renewal")).toBe("/account?membership=still-on");
      expect(await rowOf(m.id)).toEqual({ status: "active", cancelAt: null });
      expect(updates, "Stripe took nothing").toEqual([]);
    });

    it("turning it back on leaves the end date, whether or not Stripe's echo has made the row cancelled", async () => {
      const ending = await payingMember();
      const cancelled = await payingMember();
      const end = new Date(Date.now() + 335 * 86_400_000);
      await db.update(schema.memberships).set({ cancelAt: end }).where(eq(schema.memberships.memberId, ending.id));
      // Stripe's `cancel_membership` shape: the flip back to active comes first
      // on this row, so the refusal has to put it back.
      await db.update(schema.memberships).set({ status: "cancelled", cancelAt: end }).where(eq(schema.memberships.memberId, cancelled.id));
      for (const m of [ending, cancelled]) updateRefusedWith.set(m.subscriptionId!, new FakeStripeError("Stripe is having a bad night", "api_error"));

      expect(await membership.setOwnAutoRenewal({ id: ending.id, role: "member" }, true)).toEqual({ ok: false, reason: "stripe_refused" });
      expect(await rowOf(ending.id)).toEqual({ status: "active", cancelAt: end.toISOString() });
      expect(await accountPost(cancelled.id, "resume-renewal")).toBe("/account?membership=still-off");
      expect(await rowOf(cancelled.id)).toEqual({ status: "cancelled", cancelAt: end.toISOString() });
    });
  });

  // 🛑 A PAID RENEWAL CLEARS AN END DATE STRIPE NEVER HAD, and only that one.
  // Stripe cancels at a period end, so an end date before the period it has
  // just collected is not Stripe's; one at that period end is.
  describe("a paid renewal and the row's end date", () => {
    const renew = (subscriptionId: string, currentPeriodEnd: Date, invoiceId: string) =>
      stripe.applySettlement({ kind: "renew_membership", subscriptionId, invoiceId, currentPeriodEnd, billingReason: "subscription_cycle", amountPaidPennies: 5000 });
    const cancelAtOf = async (memberId: string) => {
      const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, memberId));
      return row!.cancelAt?.toISOString() ?? null;
    };

    it("clears an end date the renewal has run past", async () => {
      // An end date Stripe never had: this period's end, on a subscription Stripe renewed.
      const m = await payingMember();
      const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m.id));
      const periodEnd = row!.currentPeriodEnd!;
      await db.update(schema.memberships).set({ cancelAt: periodEnd }).where(eq(schema.memberships.memberId, m.id));

      await renew(m.subscriptionId!, new Date(periodEnd.getTime() + 365 * 86_400_000), "in_stale");
      expect(await cancelAtOf(m.id)).toBeNull();
    });

    it("keeps one at the end of the period just paid for: Stripe still holds that cancel", async () => {
      // A renewal paid late (a 3D Secure confirmation, a retry) after the member
      // turned auto-renewal off for the period it pays for.
      const m = await payingMember();
      const paidTo = new Date(Date.now() + 365 * 86_400_000);
      await db.update(schema.memberships).set({ cancelAt: paidTo }).where(eq(schema.memberships.memberId, m.id));

      await renew(m.subscriptionId!, paidTo, "in_late");
      expect(await cancelAtOf(m.id)).toBe(paidTo.toISOString());
    });
  });

  // ── the card on the dashboard ──────────────────────────────────────────────

  describe("captureSubscriptionCard", () => {
    it("writes the brand and last four off the subscription's default card", async () => {
      // 🛑 THE FIRST TEST THAT HAS EVER SEEN THESE COLUMNS WRITTEN BY CODE.
      // Reached through `renew_membership`, which is how it is reached in
      // production — an `invoice.payment_succeeded` arriving after a renewal.
      const m = await payingMember();
      subs.set(m.subscriptionId!, { status: "active", card: { brand: "visa", last4: "4242", exp_month: 10, exp_year: 2027 } });

      const res = await stripe.applySettlement({
        kind: "renew_membership",
        subscriptionId: m.subscriptionId!,
        invoiceId: "in_1",
        currentPeriodEnd: new Date(Date.now() + 365 * 86_400_000),
        billingReason: "subscription_cycle",
        amountPaidPennies: 5000,
      });
      expect(res.changed).toBe(1);

      const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m.id));
      expect(row!.cardBrand).toBe("visa");
      expect(row!.cardLast4).toBe("4242");
      // 🛑 AND THE EXPIRY. A renewal is the one moment Harbour
      // is guaranteed to see the live card, so it is also the moment a stored
      // expiry left over from a card that has since been replaced gets corrected
      // — the backstop behind the two `payment_method.*` events.
      expect(row!.cardExpMonth).toBe(10);
      expect(row!.cardExpYear).toBe(2027);
    });

    it("leaves the stored card alone when Stripe returns none, rather than blanking it", async () => {
      // A subscription with no default payment method (invoiced, or mid-update).
      // Nulling the columns here would make `awaitsCard` ask a paying member to
      // add a card they already have — the early return is the behaviour, and it
      // is asserted against a row that already holds one.
      const m = await payingMember();
      await db.update(schema.memberships).set({ cardBrand: "mastercard", cardLast4: "5555" }).where(eq(schema.memberships.memberId, m.id));
      subs.set(m.subscriptionId!, { status: "active" });

      await stripe.applySettlement({
        kind: "renew_membership",
        subscriptionId: m.subscriptionId!,
        invoiceId: "in_2",
        currentPeriodEnd: new Date(Date.now() + 365 * 86_400_000),
        billingReason: "subscription_cycle",
        amountPaidPennies: 5000,
      });

      const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m.id));
      expect(row!.cardBrand).toBe("mastercard");
      expect(row!.cardLast4).toBe("5555");
    });

    it("does not fail the settlement when Stripe cannot be read at all", async () => {
      // Best-effort by design: a card that cannot be read is a cosmetic gap on the
      // dashboard, while a webhook that throws is a renewal Stripe redelivers for
      // three days. The subscription is deliberately absent from the fake, so
      // `retrieve` throws resource_missing inside the capture.
      const m = await payingMember();
      subs.delete(m.subscriptionId!);

      const res = await stripe.applySettlement({
        kind: "renew_membership",
        subscriptionId: m.subscriptionId!,
        invoiceId: "in_3",
        currentPeriodEnd: new Date(Date.now() + 365 * 86_400_000),
        billingReason: "subscription_cycle",
        amountPaidPennies: 5000,
      });
      expect(res.changed, "the renewal still landed").toBe(1);
      const [row] = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, m.id));
      expect(row!.cardBrand).toBeNull();
      expect(row!.status).toBe("active");
    });
  });
});
