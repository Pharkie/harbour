import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// 🛑 NO STRIPE SUBSCRIPTION OUTLIVES THE PERIOD IT PAID FOR.
//
// One rule, three enforcement points and a backstop, so it is tested as one
// thing rather than scattered across the archive, lapse and settlement suites.
//
// The rule is upstream, not in the webhook: a rejoined member must never pay
// twice through a never-cancelled mandate plus the subscription they have
// just bought, and the way to that is archiving a record or lapsing a
// membership leaving the subscription running.
//
// 🛑 "THE PERIOD IT PAID FOR", NOT "ITS MEMBERSHIP", and the difference is a
// member's money. Turning auto-renewal off writes `cancelled` IMMEDIATELY while
// the subscription stays live until the end of the period already bought, so
// somebody who cancels in month two of twelve is `cancelled` and still a member
// for ten more months. Cancelling on a status change would take ten months they
// paid for. The trigger is a membership ENDING, never a status changing.
//
// The other half of that care is the LAPSE path, which is where this rule could
// have cost people their memberships — see the recovery test below.
class FakeStripeError extends Error {
  code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}
/** What Stripe is holding. Anything absent does not exist (`resource_missing`). */
const subs = new Map<string, {
  status: string;
  items?: { data: { current_period_end: number }[] };
  latest_invoice?: { id?: string; status: string; amount_paid?: number; lines: { data: { period: { end: number } }[] } };
}>();
const cancelled: string[] = [];
const retrieved: string[] = [];
let afterLapseScan: (() => Promise<void>) | null = null;
let beforeSubscriptionRead: ((id: string) => Promise<void>) | null = null;
const cancelRefusedWith = new Map<string, Error>();
let beforeSubscriptionCancel: ((id: string) => void) | null = null;
const invoiceHistory = new Map<string, { id: string; amount_paid: number; status_transitions: { paid_at: number | null }; lines?: { data: { period: { end: number } }[] } }[]>();
const invoiceReadRefusedWith = new Map<string, Error>();
const customersDeleted: string[] = [];
/** Run once, just before a customer is deleted (a payment landing mid-erase). */
let customerHook: (() => Promise<void>) | null = null;
/** Subscriptions and customers Stripe holds that name a member in metadata. */
const subsByMember = new Map<string, { id: string; customer: string }[]>();
const customersByMember = new Map<string, string[]>();
const customerRefusedWith = new Map<string, Error>();
/** Checkout Sessions Stripe holds, by id; `expired` is what was closed. */
const sessionsHeld = new Map<string, Record<string, unknown>>();
const expired: string[] = [];
const expireRefusedWith = new Map<string, Error>();
/** A Session Stripe will not answer about. */
const retrieveRefusedWith = new Map<string, Error>();

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: FakeStripeError };
    checkout = {
      sessions: {
        create: async () => ({ id: "cs_fake", url: "https://checkout.stripe.test/s" }),
        retrieve: async (id: string) => {
          const refusal = retrieveRefusedWith.get(id);
          if (refusal) throw refusal;
          const s = sessionsHeld.get(id);
          if (!s) throw new FakeStripeError(`No such session: ${id}`, "resource_missing");
          return s;
        },
        expire: async (id: string) => {
          const refusal = expireRefusedWith.get(id);
          if (refusal) throw refusal;
          expired.push(id);
          return { id, status: "expired" };
        },
      },
    };
    customers = {
      create: async () => ({ id: "cus_new_fake" }),
      search: async function* ({ query }: { query: string }) {
        for (const id of customersByMember.get(query.split("'")[3]!) ?? []) yield { id };
      },
      del: async (id: string) => {
        const hook = customerHook;
        customerHook = null;
        await hook?.();
        const refusal = customerRefusedWith.get(id);
        if (refusal) throw refusal;
        if (customersDeleted.includes(id)) throw new FakeStripeError("No such customer", "resource_missing");
        customersDeleted.push(id);
        return { id, deleted: true };
      },
    };
    invoices = {
      list: async function* ({ subscription, status }: { subscription: string; status: string }) {
        expect(status).toBe("paid");
        const refusal = invoiceReadRefusedWith.get(subscription);
        if (refusal) throw refusal;
        for (const invoice of invoiceHistory.get(subscription) ?? []) yield invoice;
      },
    };
    subscriptions = {
      search: async function* ({ query }: { query: string }) {
        for (const s of subsByMember.get(query.split("'")[3]!) ?? []) yield s;
      },
      retrieve: async (id: string) => {
        retrieved.push(id);
        await beforeSubscriptionRead?.(id);
        const s = subs.get(id);
        if (!s) throw new FakeStripeError(`No such subscription: ${id}`, "resource_missing");
        return { id, ...s };
      },
      cancel: async (id: string) => {
        const refusal = cancelRefusedWith.get(id);
        if (refusal) throw refusal;
        beforeSubscriptionCancel?.(id);
        subs.set(id, { status: "canceled" });
        cancelled.push(id);
        return { id, status: "canceled" };
      },
    };
  }
  return { default: FakeStripe };
});

vi.mock("../../src/services/welcome-gate.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/welcome-gate.js")>();
  return {
    ...actual,
    welcomeGate: async (ids: readonly string[]) => {
      const gate = await actual.welcomeGate(ids);
      const hook = afterLapseScan;
      afterLapseScan = null;
      await hook?.();
      return gate;
    },
  };
});

/** True makes Harbour behave as if no Stripe key were set. */
let stripeOff = false;
vi.mock("../../src/services/stripe-client.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/stripe-client.js")>();
  return { ...actual, isStripeConfigured: () => !stripeOff && actual.isStripeConfigured() };
});

// Storage reads this once, at load: a scratch folder, so a test can make one
// file impossible to delete (a directory where the file should be).
const STORAGE = mkdtempSync(join(tmpdir(), "harbour-mandates-"));
process.env.STORAGE_DIR = STORAGE;

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("no subscription outlives the period it paid for (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let stripe: typeof import("../../src/services/stripe.js");
  let archive: typeof import("../../src/services/member-archive.js");
  let lapse: typeof import("../../src/services/lapse-memberships.js");
  let tierId: string;

  const DAY = 24 * 3600 * 1000;
  const now = new Date("2026-09-01T12:00:00Z");

  beforeAll(async () => {
    // Read into a module-level const at import, so it must be stubbed before the
    // dynamic imports below.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    stripe = await import("../../src/services/stripe.js");
    archive = await import("../../src/services/member-archive.js");
    lapse = await import("../../src/services/lapse-memberships.js");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    subs.clear();
    cancelled.length = 0;
    retrieved.length = 0;
    afterLapseScan = null;
    beforeSubscriptionRead = null;
    cancelRefusedWith.clear();
    beforeSubscriptionCancel = null;
    invoiceHistory.clear();
    invoiceReadRefusedWith.clear();
    customersDeleted.length = 0;
    customerHook = null;
    subsByMember.clear();
    customersByMember.clear();
    customerRefusedWith.clear();
    sessionsHeld.clear();
    expired.length = 0;
    expireRefusedWith.clear();
    retrieveRefusedWith.clear();
    stripeOff = false;
    const [t] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_uk" })
      .returning();
    tierId = t!.id;
  });

  const auditFor = async (memberId: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.subjectId, memberId));
  const memberRow = async (id: string) => (await db.select().from(schema.members).where(eq(schema.members.id, id)))[0];
  const membershipRows = async (id: string) => db.select().from(schema.memberships).where(eq(schema.memberships.memberId, id));

  /** A person with one membership in `status`, optionally on a live mandate. */
  async function aMemberWith(
    email: string,
    opts: { status: "active" | "lapsed" | "cancelled"; subscriptionId?: string; subStatus?: string; endsAt?: Date | null },
  ) {
    const [m] = await db.insert(schema.members).values({ email, firstName: "Mem", lastName: "Ber" }).returning();
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId,
      status: opts.status,
      renewalType: "auto",
      currentPeriodEnd: opts.endsAt ?? null,
      ...(opts.subscriptionId ? { stripeSubscriptionId: opts.subscriptionId } : {}),
    });
    if (opts.subscriptionId) subs.set(opts.subscriptionId, { status: opts.subStatus ?? "active" });
    return m!.id;
  }

  // ── 1. Archive ─────────────────────────────────────────────────────────────

  describe("archiving a record ends its mandate", () => {
    it("cancels the subscription the archived record still carried", async () => {
      const id = await aMemberWith("filed@example.org", { status: "lapsed", subscriptionId: "sub_stale" });
      const [staff] = await db.insert(schema.members).values({ email: "s1@example.org", firstName: "St", lastName: "Aff" }).returning();

      const res = await archive.archiveMember({ id: staff!.id, role: "superadmin" }, id, { reason: "Lapsed 24 months" });

      expect(res.ok).toBe(true);
      expect(cancelled).toEqual(["sub_stale"]);
      const entry = (await auditFor(id)).find((r) => r.action === "membership.old_mandate_cancelled");
      expect(entry).toBeTruthy();
      expect((entry!.detail as { subscriptionId?: string; context?: string }).subscriptionId).toBe("sub_stale");
      expect((entry!.detail as { context?: string }).context).toBe("archive");
      // No actor even here: a person chose to archive, but nobody chose to
      // cancel this — the rule did.
      expect(entry!.actorId).toBeNull();
      expect(entry!.subjectLabel).toBe("Mem Ber");
    });

    it("🛑 the unattended 24-month job cancels too, because it shares the one write", async () => {
      const id = await aMemberWith("swept@example.org", { status: "lapsed", subscriptionId: "sub_job" });

      // `archiveMemberSystem` is the job's entry point — no actor, nobody
      // watching. If the cancel lived on the staff path instead of in
      // `applyArchive`, this is the call that would silently skip it, and it is
      // the one that runs on hundreds of records unattended.
      const res = await archive.archiveMemberSystem(id, { reason: "Lapsed 24 months" });

      expect(res.ok).toBe(true);
      expect(cancelled).toEqual(["sub_job"]);
      expect((await auditFor(id)).some((r) => r.action === "membership.old_mandate_cancelled")).toBe(true);
    });

    it("🛑 still archives when Stripe refuses, and NAMES the mandate it could not end", async () => {
      const id = await aMemberWith("stripedown@example.org", { status: "lapsed", subscriptionId: "sub_wont_die" });
      cancelRefusedWith.set("sub_wont_die", new Error("Stripe is having a bad night"));

      const res = await archive.archiveMemberSystem(id, { reason: "Lapsed 24 months" });

      // The job runs on hundreds of records with nobody watching. A record must
      // not stay un-archived because a third party had an outage.
      expect(res.ok).toBe(true);
      expect((await memberRow(id))!.filingState).toBe("archived");
      const entry = (await auditFor(id)).find((r) => r.action === "membership.old_mandate_not_cancelled");
      expect(entry).toBeTruthy();
      expect((entry!.detail as { subscriptionId?: string }).subscriptionId).toBe("sub_wont_die");
      expect((entry!.detail as { error?: string }).error).toContain("bad night");
    });

    it("🛑 still refuses to archive a live membership, so the cancel can never reach one", async () => {
      // The guard that makes cancelling at archive time SAFE. Someone who turned
      // auto-renewal off in month two is `cancelled` with months still paid for,
      // and their subscription is legitimately live. Archiving is refused, so
      // this rule never gets the chance to take what they paid for.
      // Paid for 300 days from the REAL clock: the archive reads that clock, not `now`.
      const id = await aMemberWith("paidup@example.org", {
        status: "cancelled",
        subscriptionId: "sub_paid_until_next_year",
        endsAt: new Date(Date.now() + 300 * DAY),
      });

      const res = await archive.archiveMemberSystem(id, { reason: "too eager" });

      expect(res).toMatchObject({ ok: false, reason: "still_a_member" });
      expect(cancelled).toEqual([]);
      expect(subs.get("sub_paid_until_next_year")!.status).toBe("active");
    });

    it("touches Stripe not at all for a record with no mandate", async () => {
      const id = await aMemberWith("nosub@example.org", { status: "lapsed" });

      await archive.archiveMemberSystem(id, { reason: "Lapsed 24 months" });

      expect(retrieved).toEqual([]);
      expect((await memberRow(id))!.filingState).toBe("archived");
    });
  });

  // ── 2. Lapse ───────────────────────────────────────────────────────────────

  describe("lapsing a membership ends its mandate — unless Stripe is still collecting", () => {
    const runLapse = () => lapse.runLapseMemberships({ now, graceDaysOverride: 30, force: true });
    const overdue = new Date(now.getTime() - 45 * DAY);
    const renewedThrough = new Date(now.getTime() + 320 * DAY);

    it("keeps a renewal settled after the scan and skips all lapse side effects", async () => {
      const id = await aMemberWith("paid-during-sweep@example.org", { status: "active", subscriptionId: "sub_during_sweep", endsAt: overdue });
      afterLapseScan = async () => {
        await stripe.applySettlement({
          kind: "renew_membership",
          subscriptionId: "sub_during_sweep",
          currentPeriodEnd: renewedThrough,
          invoiceId: "in_during_sweep",
          billingReason: "subscription_cycle",
          amountPaidPennies: 5000,
        });
      };

      const report = await runLapse();

      expect(report).toMatchObject({ lapsed: 0, skipped: { changedSinceRead: 1 }, notice: { due: 0 } });
      expect((await membershipRows(id))[0]).toMatchObject({ status: "active", currentPeriodEnd: renewedThrough });
      expect(cancelled).toEqual([]);
      expect((await auditFor(id)).some((row) => row.action === "membership.lapsed")).toBe(false);
    });

    it("keeps a checkout that adopts a subscription after the scan, before its period end is recorded", async () => {
      const id = await aMemberWith("adopted-during-sweep@example.org", { status: "active", endsAt: overdue });
      subs.set("sub_adopted", { status: "active" });
      afterLapseScan = async () => {
        await stripe.applySettlement({
          kind: "activate_membership",
          subscriptionId: "sub_adopted",
          customerId: "cus_adopted",
          memberId: id,
          tierId,
          rejoinMemberId: null,
          rejoinMarketingOptIn: false,
        });
      };

      const report = await runLapse();

      expect(report).toMatchObject({ lapsed: 0, skipped: { changedSinceRead: 1 }, notice: { due: 0 } });
      expect((await membershipRows(id))[0]).toMatchObject({ status: "active", currentPeriodEnd: overdue, stripeSubscriptionId: "sub_adopted" });
      expect(cancelled).toEqual([]);
    });

    it("checks for a late payment even after Stripe ended the mandate", async () => {
      const id = await aMemberWith("ended-retry@example.org", { status: "active", subscriptionId: "sub_ended", endsAt: overdue });
      await stripe.applySettlement({ kind: "cancel_membership", subscriptionId: "sub_ended", ended: true, retriesExhausted: true, cancelAt: now });
      const periodEnd = renewedThrough.getTime() / 1000;
      subs.set("sub_ended", {
        status: "canceled",
        items: { data: [{ current_period_end: periodEnd }] },
        latest_invoice: { status: "paid", lines: { data: [{ period: { end: periodEnd } }] } },
      });
      expect(await runLapse()).toMatchObject({ lapsed: 0, skipped: { paidAhead: 1 }, notice: { due: 0 } });
      expect((await membershipRows(id))[0]).toMatchObject({ status: "active", stripeSubscriptionId: null });
      expect(cancelled).toEqual([]);
    });

    it.each([
      { invoiceStatus: "paid", lapsed: 0, status: "active", paidAhead: 1, cancelled: [] },
      { invoiceStatus: "open", lapsed: 1, status: "lapsed", paidAhead: 0, cancelled: ["sub_advanced"] },
    ])("requires payment before treating an advanced period as renewed ($invoiceStatus invoice)", async (expected) => {
      const id = await aMemberWith("stripe-ahead@example.org", { status: "active", subscriptionId: "sub_advanced", endsAt: overdue });
      const periodEnd = renewedThrough.getTime() / 1000;
      subs.set("sub_advanced", {
        status: "active",
        items: { data: [{ current_period_end: periodEnd }] },
        latest_invoice: { status: expected.invoiceStatus, lines: { data: [{ period: { end: periodEnd } }] } },
      });

      const report = await runLapse();

      expect(report).toMatchObject({ lapsed: expected.lapsed, skipped: { paidAhead: expected.paidAhead }, notice: { due: expected.lapsed } });
      expect((await membershipRows(id))[0]!.status).toBe(expected.status);
      expect(cancelled).toEqual(expected.cancelled);
    });

    it("undoes a lapse if Stripe collects just before cancellation and the webhook has yet to arrive", async () => {
      const id = await aMemberWith("late-stripe-payment@example.org", { status: "active", subscriptionId: "sub_paid_late", endsAt: overdue });
      beforeSubscriptionRead = async (subscriptionId) => {
        if (subscriptionId !== "sub_paid_late" || (await membershipRows(id))[0]?.status !== "lapsed") return;
        const periodEnd = renewedThrough.getTime() / 1000;
        subs.set(subscriptionId, {
          status: "active",
          items: { data: [{ current_period_end: periodEnd }] },
          latest_invoice: { status: "paid", lines: { data: [{ period: { end: periodEnd } }] } },
        });
      };

      const report = await runLapse();

      expect(report).toMatchObject({ lapsed: 0, skipped: { paidAhead: 1 }, notice: { due: 0 } });
      expect((await membershipRows(id))[0]).toMatchObject({ status: "active", currentPeriodEnd: overdue });
      expect(cancelled).toEqual([]);
      const audit = await auditFor(id);
      expect(audit.find((row) => row.action === "membership.lapse_payment_confirmed")?.detail).toMatchObject({
        lapseAuditId: audit.find((row) => row.action === "membership.lapsed")?.id,
        restoredActive: true,
      });

      // A later manual lapse for this same membership and date does not turn
      // the corrected audit entry back into a notice owed by the sweep.
      await db.update(schema.memberships).set({ status: "lapsed" }).where(eq(schema.memberships.memberId, id));
      expect((await runLapse()).notice.due).toBe(0);
    });

    it("cancels a subscription that is plainly live on a lapsed membership", async () => {
      const id = await aMemberWith("gone@example.org", {
        status: "active",
        subscriptionId: "sub_live",
        endsAt: new Date(now.getTime() - 45 * DAY),
      });
      // The sweep compares the exact timestamp, including precision beyond a JS Date.
      await db.update(schema.memberships)
        .set({ currentPeriodEnd: sql`${schema.memberships.currentPeriodEnd} + interval '1 microsecond'` })
        .where(eq(schema.memberships.memberId, id));

      const report = await runLapse();

      expect(report.lapsed).toBe(1);
      expect(report.notice.due).toBe(1);
      expect(cancelled).toEqual(["sub_live"]);
      expect((await auditFor(id)).some((r) => r.action === "membership.old_mandate_cancelled")).toBe(true);
    });

    it("🛑 SPARES a past_due subscription — Stripe is still retrying and may yet succeed", async () => {
      const id = await aMemberWith("dunning@example.org", {
        status: "active",
        subscriptionId: "sub_retrying",
        subStatus: "past_due",
        endsAt: new Date(now.getTime() - 45 * DAY),
      });

      const report = await runLapse();

      // 🛑 THE TEST THAT STOPS THIS RULE COSTING PEOPLE THEIR MEMBERSHIPS. A
      // failed payment does not move `current_period_end`, so the grace period
      // runs out underneath a subscription that is mid-dunning. Cancelling here
      // would end Smart Retries and the card Account Updater — the two things
      // go-live turns on specifically to recover these people — and somebody
      // whose card merely expired would lose their membership silently.
      expect(report.lapsed).toBe(1);
      expect(cancelled).toEqual([]);
      expect(subs.get("sub_retrying")!.status).toBe("past_due");
      // Silent, too: Stripe working normally is not an event. A line every night
      // saying "left this one alone" is noise about the system working.
      expect((await auditFor(id)).some((r) => r.action.startsWith("membership.old_mandate"))).toBe(false);
    });

    it("🛑 spares an unpaid subscription for the same reason", async () => {
      await aMemberWith("unpaid@example.org", {
        status: "active",
        subscriptionId: "sub_unpaid",
        subStatus: "unpaid",
        endsAt: new Date(now.getTime() - 45 * DAY),
      });

      await runLapse();

      expect(cancelled).toEqual([]);
    });

    it("🛑 AND THE RECOVERY STILL WORKS END TO END, which is the whole reason for the exception", async () => {
      const id = await aMemberWith("recovers@example.org", {
        status: "active",
        subscriptionId: "sub_retrying",
        subStatus: "past_due",
        endsAt: new Date(now.getTime() - 45 * DAY),
      });

      await runLapse();
      expect((await membershipRows(id))[0]!.status).toBe("lapsed");

      // 🛑 THIS IS THE LOAD-BEARING LINE, and it is here because the rest of the
      // test passes without it even when the recovery HAS been destroyed. The
      // settlement below works off the row's subscription id and never asks
      // Stripe anything, so it would happily "recover" a member whose mandate we
      // had just cancelled — a green that describes a member who, in reality,
      // will never be charged again because there is nothing left to charge.
      // The mandate surviving in Stripe is what recovery actually depends on.
      expect(subs.get("sub_retrying")!.status).toBe("past_due");

      // Stripe's retry finally succeeds — the card was replaced, or the Account
      // Updater refreshed it. This is a real path today and it must survive
      // everything above.
      const res = await stripe.applySettlement({
        kind: "renew_membership",
        subscriptionId: "sub_retrying",
        currentPeriodEnd: new Date(now.getTime() + 365 * DAY),
        invoiceId: "in_recovered",
        billingReason: "subscription_cycle",
        amountPaidPennies: 5000,
      });

      expect(res.changed).toBe(1);
      const [row] = await membershipRows(id);
      expect(row!.status).toBe("active");
      expect(row!.paymentFailedAt).toBeNull();
    });

    it("🛑 still lapses when Stripe refuses, and names the mandate", async () => {
      const id = await aMemberWith("refused@example.org", {
        status: "active",
        subscriptionId: "sub_stuck",
        endsAt: new Date(now.getTime() - 45 * DAY),
      });
      cancelRefusedWith.set("sub_stuck", new Error("Stripe is having a bad night"));

      const report = await runLapse();

      // Unattended job, same posture as the archive: the membership lapses on
      // its own terms and the mandate gets an entry naming it.
      expect(report.lapsed).toBe(1);
      expect((await membershipRows(id))[0]!.status).toBe("lapsed");
      expect((await auditFor(id)).some((r) => r.action === "membership.old_mandate_not_cancelled")).toBe(true);
    });

    const endedWith = (email: string, subscriptionId: string) =>
      aMemberWith(email, { status: "active", subscriptionId, endsAt: new Date(now.getTime() - 45 * DAY) });
    const nextNight = () => lapse.runLapseMemberships({ now: new Date(now.getTime() + DAY), graceDaysOverride: 30, force: true });
    const actions = async (id: string, action: string) => (await auditFor(id)).filter((r) => r.action === action);

    /** The state a run leaves when it dies between ending the membership and
     *  cancelling: ended, on the record, and nothing asked of Stripe. */
    const lapseAndDie = async () => {
      stripeOff = true;
      await runLapse();
      stripeOff = false;
    };

    it("🛑 cancels on the next night what a run that died never got to, and asks Stripe no more", async () => {
      const id = await endedWith("died@example.org", "sub_left");
      subs.set("sub_left", { status: "active" });
      await lapseAndDie();
      expect(cancelled).toEqual([]);

      await nextNight();
      expect(cancelled).toEqual(["sub_left"]);
      expect(await actions(id, "membership.old_mandate_cancelled")).toHaveLength(1);

      retrieved.length = 0;
      await nextNight();
      expect(retrieved).toEqual([]);
    });

    it("🛑 tries a failed cancel again each night, telling the office once", async () => {
      const id = await endedWith("again@example.org", "sub_again");
      subs.set("sub_again", { status: "active" });
      cancelRefusedWith.set("sub_again", new Error("no answer"));
      await runLapse();
      await nextNight();
      await nextNight();
      expect(await actions(id, "membership.old_mandate_not_cancelled")).toHaveLength(1);

      cancelRefusedWith.clear();
      await nextNight();
      expect(cancelled).toEqual(["sub_again"]);
      expect(await actions(id, "membership.old_mandate_cancelled")).toHaveLength(1);
    });

    it("records a subscription Stripe had already ended, with Stripe's word for it, and asks no more", async () => {
      const id = await endedWith("gone@example.org", "sub_gone");
      subs.set("sub_gone", { status: "canceled" });
      await runLapse();
      retrieved.length = 0;
      await nextNight();
      await nextNight();
      expect(retrieved).toEqual(["sub_gone"]);
      const lines = await actions(id, "membership.old_mandate_cancelled");
      expect(lines).toHaveLength(1);
      expect(lines[0]!.detail).toMatchObject({ status: "canceled" });
    });

    it("🛑 never counts a subscription Stripe has not heard of as done", async () => {
      const id = await endedWith("unknown@example.org", "sub_unknown");
      subs.delete("sub_unknown");
      await runLapse();
      retrieved.length = 0;
      await nextNight();
      await nextNight();
      expect(retrieved).toEqual(["sub_unknown", "sub_unknown"]);
      expect(await actions(id, "membership.old_mandate_cancelled")).toEqual([]);
    });

    /** Each change made to somebody between the run that ended their membership
     *  and the next. Each is held off by its own condition. */
    const itLeavesAlone = (name: string, change: (memberId: string) => Promise<unknown>) =>
      it(`🛑 leaves alone ${name}`, async () => {
        const id = await endedWith("changed@example.org", "sub_changed");
        await lapseAndDie();
        await change(id);
        await nextNight();
        expect(cancelled).toEqual([]);
      });
    const onTheirRow = (memberId: string, set: Partial<typeof schema.memberships.$inferInsert>) =>
      db.update(schema.memberships).set(set).where(eq(schema.memberships.memberId, memberId));
    const later = () => Math.floor(now.getTime() / 1000) + 300 * 86400;

    itLeavesAlone("somebody who has rejoined on a new row", (id) =>
      db.insert(schema.memberships).values({ memberId: id, tierId, status: "active" }));
    itLeavesAlone("a row given a new subscription", async (id) => {
      subs.set("sub_new", { status: "active" });
      await onTheirRow(id, { stripeSubscriptionId: "sub_new" });
    });
    itLeavesAlone("a row whose end date has moved", (id) => onTheirRow(id, { currentPeriodEnd: new Date(now.getTime() - 40 * DAY) }));
    itLeavesAlone("a row staff have put back to pending", (id) => onTheirRow(id, { status: "pending" }));
    itLeavesAlone("a row a merge has moved to another person", async (id) => {
      const survivor = await aMemberWith("survivor@example.org", { status: "lapsed" });
      await db.delete(schema.memberships).where(eq(schema.memberships.memberId, survivor));
      await onTheirRow(id, { memberId: survivor });
    });
    itLeavesAlone("an archived record", (id) =>
      db.update(schema.members).set({ deletedAt: new Date() }).where(eq(schema.members.id, id)));
    itLeavesAlone("an erased person", (id) => db.delete(schema.members).where(eq(schema.members.id, id)));
    itLeavesAlone("a subscription somebody else is live on", async () => {
      const other = await aMemberWith("other@example.org", { status: "active" });
      await onTheirRow(other, { stripeSubscriptionId: "sub_changed" });
    });
    itLeavesAlone("a subscription Stripe is retrying", async () => {
      subs.set("sub_changed", { status: "past_due" });
    });
    itLeavesAlone("a payment ahead that Harbour has not heard of", async () => {
      subs.set("sub_changed", { status: "active", items: { data: [{ current_period_end: later() }] }, latest_invoice: { status: "paid", lines: { data: [{ period: { end: later() } }] } } });
    });

    it("🛑 asks again under the lock: a renewal landing while Stripe answers is not cancelled", async () => {
      const id = await endedWith("midway@example.org", "sub_midway");
      await lapseAndDie();
      beforeSubscriptionRead = async () => {
        await onTheirRow(id, { status: "active", currentPeriodEnd: new Date(now.getTime() + 300 * DAY) });
      };
      await nextNight();
      expect(cancelled).toEqual([]);
    });

    it("🛑 two runs at once file one cancel and no failure", async () => {
      const id = await endedWith("twice@example.org", "sub_twice");
      await lapseAndDie();
      // Both have read Stripe before either cancels, and Stripe refuses the second.
      let reads = 0;
      let bothRead!: () => void;
      const both = new Promise<void>((resolve) => (bothRead = resolve));
      beforeSubscriptionRead = async () => {
        if (++reads === 2) bothRead();
        await both;
      };
      beforeSubscriptionCancel = (sub) => cancelRefusedWith.set(sub, new Error("already canceled"));

      await Promise.all([nextNight(), nextNight()]);

      expect(await actions(id, "membership.old_mandate_cancelled")).toHaveLength(1);
      expect(await actions(id, "membership.old_mandate_not_cancelled")).toEqual([]);
    });

    it("🛑 still lapses tonight when the list of earlier ones cannot be read, and fails the job", async () => {
      const id = await endedWith("tonight@example.org", "sub_tonight");
      const { db: appDb } = await import("../../src/db/client.js");
      const real = appDb.selectDistinct.bind(appDb);
      const spy = vi.spyOn(appDb, "selectDistinct").mockImplementation(((fields: Record<string, never>) => {
        if ("membershipId" in fields) throw new Error("list unreadable");
        return real(fields);
      }) as typeof appDb.selectDistinct);

      await expect(lapse.runLapseJob({ now, graceDaysOverride: 30, force: true })).rejects.toThrow("list unreadable");
      spy.mockRestore();

      expect((await membershipRows(id))[0]!.status).toBe("lapsed");
      expect(cancelled).toEqual(["sub_tonight"]);
    });

    it("leaves a membership that is not lapsing alone entirely", async () => {
      await aMemberWith("current@example.org", {
        status: "active",
        subscriptionId: "sub_fine",
        endsAt: new Date(now.getTime() + 100 * DAY),
      });

      const report = await runLapse();

      expect(report.lapsed).toBe(0);
      expect(retrieved).toEqual([]);
      expect(cancelled).toEqual([]);
    });
  });

  // ── 3. Activation ──────────────────────────────────────────────────────────

  describe("an activation ends the mandate it replaces", () => {
    it("🛑 cancels the old subscription on an ORDINARY activation, not just a rejoin", async () => {
      // No rejoin marker anywhere: a plain member whose row already carried a
      // subscription id, activating onto a new one. This is the case that
      // creates superseded mandates in the ordinary course of business, and it
      // is what generalising the rejoin fix was for.
      const id = await aMemberWith("renewed@example.org", { status: "lapsed", subscriptionId: "sub_previous" });

      const res = await stripe.applySettlement({
        kind: "activate_membership",
        subscriptionId: "sub_current",
        customerId: "cus_x",
        memberId: id,
        tierId,
        rejoinMemberId: null,
        rejoinMarketingOptIn: false,
      });

      expect(res.changed).toBe(1);
      expect(cancelled).toEqual(["sub_previous"]);
      const [row] = await membershipRows(id);
      expect(row!.stripeSubscriptionId).toBe("sub_current");
      const entry = (await auditFor(id)).find((r) => r.action === "membership.old_mandate_cancelled");
      expect((entry!.detail as { context?: string }).context).toBe("activation");
    });

    it("🛑 never cancels the subscription being activated", async () => {
      const id = await aMemberWith("keeps@example.org", { status: "lapsed", subscriptionId: "sub_previous" });
      subs.set("sub_current", { status: "active" });

      await stripe.applySettlement({
        kind: "activate_membership",
        subscriptionId: "sub_current",
        customerId: "cus_x",
        memberId: id,
        tierId,
        rejoinMemberId: null,
        rejoinMarketingOptIn: false,
      });

      expect(cancelled).not.toContain("sub_current");
      expect(subs.get("sub_current")!.status).toBe("active");
    });

    it("🛑 a REPLAYED old session does not point the row back at a dead mandate and kill the live one", async () => {
      // `checkout.session.completed` is replayable on purpose: the Stripe
      // dashboard has a "Resend" button, and Stripe's own retry window is days
      // wide. The activation had no sense of time — it took the member's NEWEST
      // membership row rather than the row carrying the subscription the event
      // named, and `supersededMandateIds` then returned every OTHER id. So one
      // press of Resend on last year's session wrote the row back to the dead
      // subscription and cancelled the live, paying one, immediately: activation
      // does not spare paying retries the way the lapse path does.
      const id = await aMemberWith("moved-on@example.org", { status: "active", subscriptionId: "sub_this_year" });
      await db.update(schema.memberships).set({ startedAt: new Date("2026-08-01T00:00:00Z") }).where(eq(schema.memberships.memberId, id));
      subs.set("sub_last_year", { status: "canceled" });

      const res = await stripe.applySettlement({
        kind: "activate_membership",
        subscriptionId: "sub_last_year",
        customerId: "cus_x",
        memberId: id,
        tierId,
        rejoinMemberId: null,
        rejoinMarketingOptIn: false,
        // The Checkout Session's own `created` — when they paid, not when Stripe
        // redelivered it.
        occurredAt: new Date("2025-08-01T00:00:00Z"),
      });

      // 🛑 THE LOAD-BEARING ASSERTION, AND IT GOES FIRST so that removing the
      // guard fails on the harm rather than on the bookkeeping. The row being
      // untouched is worth little on its own; what a member loses here is the
      // mandate that is actually collecting their money.
      expect(cancelled).toEqual([]);
      expect(subs.get("sub_this_year")!.status).toBe("active");
      expect(res.changed).toBe(0);
      const [row] = await membershipRows(id);
      expect(row!.stripeSubscriptionId).toBe("sub_this_year");
      expect(row!.status).toBe("active");
      // Filed rather than swallowed — a mandate that could still produce a
      // Checkout replay is something the office should know about.
      expect((await auditFor(id)).some((r) => r.action === "membership.superseded_mandate_payment")).toBe(true);
    });

    it("🛑 and a genuine renewal by NEW checkout still goes through — the guard is TIME-ordered, not state-ordered", async () => {
      // The case a blanket "refuse when the row holds a different subscription"
      // would have broken, and it looks identical to the replay above: a row
      // holding an old subscription id, an activation naming a different one. The
      // only thing that tells them apart is WHEN the person paid. Without this
      // test the guard passes by refusing everything.
      const id = await aMemberWith("renewing@example.org", { status: "lapsed", subscriptionId: "sub_previous" });
      await db.update(schema.memberships).set({ startedAt: new Date("2025-09-01T00:00:00Z") }).where(eq(schema.memberships.memberId, id));

      const res = await stripe.applySettlement({
        kind: "activate_membership",
        subscriptionId: "sub_current",
        customerId: "cus_x",
        memberId: id,
        tierId,
        rejoinMemberId: null,
        rejoinMarketingOptIn: false,
        occurredAt: now,
      });

      expect(res.changed).toBe(1);
      expect(cancelled).toEqual(["sub_previous"]);
      const [row] = await membershipRows(id);
      expect(row!.stripeSubscriptionId).toBe("sub_current");
    });

    it("🛑 a redelivery of the SAME session does not move the membership's start date", async () => {
      // Not tidiness. `startedAt` is the floor the staleness guard above measures
      // against, so a settlement that re-stamped it on every delivery was moving
      // the one field that protects it — and each redelivery pushed the floor
      // forward to now, which is also simply a lie about when the membership began.
      const id = await aMemberWith("resent@example.org", { status: "active", subscriptionId: "sub_theirs" });
      const started = new Date("2026-08-01T00:00:00Z");
      await db.update(schema.memberships).set({ startedAt: started }).where(eq(schema.memberships.memberId, id));

      await stripe.applySettlement({
        kind: "activate_membership",
        subscriptionId: "sub_theirs",
        customerId: "cus_x",
        memberId: id,
        tierId,
        rejoinMemberId: null,
        rejoinMarketingOptIn: false,
        occurredAt: started,
      });

      const [row] = await membershipRows(id);
      expect(row!.startedAt?.toISOString()).toBe(started.toISOString());
    });

    it("a first-time join has nothing to supersede, so nothing is cancelled", async () => {
      const [m] = await db.insert(schema.members).values({ email: "first@example.org", firstName: "First", lastName: "Timer" }).returning();
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId, status: "pending", renewalType: "auto" });

      await stripe.applySettlement({
        kind: "activate_membership",
        subscriptionId: "sub_their_first",
        customerId: "cus_x",
        memberId: m!.id,
        tierId,
        rejoinMemberId: null,
        rejoinMarketingOptIn: false,
      });

      // 🛑 THE CLAIM IS `cancelled`. Every activation asks Stripe about the
      // subscription it has just recorded, because the renewal date, the card and
      // the paid first invoice all live on it (`completeActivation`,
      // services/stripe.ts), rather than waiting on an invoice event that may
      // arrive first, late or not at all. A retrieve is therefore the ordinary
      // case; a CANCEL against a first-time joiner never is, and that is what
      // this file exists to hold.
      expect(retrieved).toEqual(["sub_their_first"]);
      expect(cancelled).toEqual([]);
    });
  });

  describe("🛑 after a merge the newest row is not the live one", () => {
    it("a paid renewal settles onto the ACTIVE row, not the newest lapsed one", async () => {
      // An imported active row (no subscription) moved onto a record that
      // already held a later, lapsed row. Activating the newest row would hit
      // `memberships_one_active_per_member` and fail the webhook on every retry.
      const [m] = await db.insert(schema.members).values({ email: "merged-in@example.org", firstName: "Mer", lastName: "Ged" }).returning();
      const [active] = await db
        .insert(schema.memberships)
        .values({ memberId: m!.id, tierId, status: "active", renewalType: "manual", startedAt: new Date(now.getTime() - 300 * DAY), currentPeriodEnd: new Date(now.getTime() + 60 * DAY), createdAt: new Date(now.getTime() - 300 * DAY) })
        .returning();
      const [lapsed] = await db
        .insert(schema.memberships)
        .values({ memberId: m!.id, tierId, status: "lapsed", renewalType: "manual", startedAt: new Date(now.getTime() - 200 * DAY), createdAt: new Date(now.getTime() - 20 * DAY) })
        .returning();

      const res = await stripe.applySettlement({
        kind: "activate_membership",
        subscriptionId: "sub_renewal",
        customerId: "cus_m",
        memberId: m!.id,
        tierId,
        rejoinMemberId: null,
        rejoinMarketingOptIn: false,
      });

      expect(res.changed).toBe(1);
      const rows = await membershipRows(m!.id);
      expect(rows.find((r) => r.id === active!.id)!.stripeSubscriptionId).toBe("sub_renewal");
      // The invoice that follows is recorded on the live row: its period end moves on.
      await stripe.applySettlement({ kind: "renew_membership", subscriptionId: "sub_renewal", customerId: "cus_m", currentPeriodEnd: new Date(now.getTime() + 365 * DAY), invoiceId: "in_renewal", billingReason: "subscription_create", amountPaidPennies: 5000 });
      const renewed = (await membershipRows(m!.id)).find((r) => r.id === active!.id)!;
      expect(renewed.currentPeriodEnd!.getTime()).toBe(now.getTime() + 365 * DAY);
      expect(rows.find((r) => r.id === active!.id)!.status).toBe("active");
      expect(rows.find((r) => r.id === lapsed!.id)!.status).toBe("lapsed");
      expect(rows.find((r) => r.id === lapsed!.id)!.stripeSubscriptionId).toBeNull();
    });
  });

  describe("🛑 merging into a record with a current membership ends the merged record's mandates", () => {
    const staff = { id: "00000000-0000-4000-8000-0000000000e1", role: "superadmin" } as unknown as Parameters<typeof import("../../src/services/member-merge.js").mergeMembers>[0];

    const lateInvoice = (subscriptionId: string, customerId: string, invoiceId: string) =>
      stripe.applySettlement({
        kind: "renew_membership",
        subscriptionId,
        customerId,
        currentPeriodEnd: new Date(now.getTime() + 365 * DAY),
        invoiceId,
        billingReason: "subscription_cycle",
        amountPaidPennies: 5000,
      });
    const paymentsFor = async (invoiceId: string) => db.select().from(schema.contributions).where(eq(schema.contributions.stripeInvoiceId, invoiceId));

    it("cancels the merged record's subscription, leaves the survivor with no customer, and notes the ids", async () => {
      const survivor = await aMemberWith("live@example.org", { status: "active", endsAt: new Date(Date.now() + 100 * DAY) });
      const merged = await aMemberWith("dupe@example.org", { status: "lapsed", subscriptionId: "sub_pastdue", subStatus: "past_due" });
      await db.update(schema.members).set({ stripeCustomerId: "cus_dupe" }).where(eq(schema.members.id, merged));

      const { mergeMembers } = await import("../../src/services/member-merge.js");
      await mergeMembers(staff, survivor, merged);

      expect(cancelled).toEqual(["sub_pastdue"]);
      expect((await auditFor(survivor)).some((r) => r.action === "membership.old_mandate_cancelled" && (r.detail as { context?: string }).context === "merge")).toBe(true);
      // Not copied: a customer on the survivor would send its card setup to the
      // Billing Portal, which starts no subscription.
      expect((await memberRow(survivor))!.stripeCustomerId).toBeNull();
      expect(await membershipRows(merged)).toHaveLength(0);
      const notes = await db.select().from(schema.memberNotes).where(eq(schema.memberNotes.memberId, survivor));
      expect(notes.some((n) => n.body.includes("sub_pastdue"))).toBe(true);

      // Card setup is still setup-mode Checkout, and a late invoice on the
      // merged record's customer is recorded against the survivor.
      const { ownCardCaptureUrl } = await import("../../src/services/membership.js");
      const card = await ownCardCaptureUrl({ id: survivor, role: "member" } as never, { successUrl: "https://x.test/ok", cancelUrl: "https://x.test/no", portalReturnUrl: "https://x.test/back" });
      expect(card).toMatchObject({ ok: true, url: "https://checkout.stripe.test/s" });
      await lateInvoice("sub_pastdue", "cus_dupe", "in_late_merged");
      expect((await paymentsFor("in_late_merged")).map((p) => p.memberId)).toEqual([survivor]);
    });

    it("both records have a customer: a late invoice on the merged one lands on the survivor, never on nobody", async () => {
      const survivor = await aMemberWith("live3@example.org", { status: "active", endsAt: new Date(now.getTime() + 100 * DAY) });
      const merged = await aMemberWith("dupe3@example.org", { status: "lapsed", subscriptionId: "sub_late" });
      await db.update(schema.members).set({ stripeCustomerId: "cus_x" }).where(eq(schema.members.id, survivor));
      await db.update(schema.members).set({ stripeCustomerId: "cus_y" }).where(eq(schema.members.id, merged));

      const { mergeMembers } = await import("../../src/services/member-merge.js");
      await mergeMembers(staff, survivor, merged);
      expect((await memberRow(survivor))!.stripeCustomerId).toBe("cus_x");

      await lateInvoice("sub_late", "cus_y", "in_late_both");
      expect((await paymentsFor("in_late_both")).map((p) => p.memberId)).toEqual([survivor]);
    });

    it("the current merged record's customer replaces the survivor's customer without losing its invoice history", async () => {
      const survivor = await aMemberWith("keep-customers@example.org", { status: "lapsed" });
      const merged = await aMemberWith("live-customers@example.org", { status: "active", endsAt: new Date(Date.now() + 100 * DAY) });
      await db.update(schema.members).set({ stripeCustomerId: "cus_old" }).where(eq(schema.members.id, survivor));
      await db.update(schema.members).set({ stripeCustomerId: "cus_live" }).where(eq(schema.members.id, merged));

      const { mergeMembers } = await import("../../src/services/member-merge.js");
      await mergeMembers(staff, survivor, merged);
      expect((await memberRow(survivor))!.stripeCustomerId).toBe("cus_live");
      expect(await memberRow(merged)).toMatchObject({ stripeCustomerId: "cus_old", mergedIntoId: survivor });

      const card = (customerId: string, last4: string) => stripe.applySettlement({ kind: "record_card", customerId, brand: "visa", last4, expMonth: 12, expYear: 2030 });
      expect((await card("cus_live", "1234")).changed).toBe(1);
      expect((await card("cus_old", "9876")).changed).toBe(0);
      expect((await membershipRows(survivor)).find((r) => r.status === "active")!.cardLast4).toBe("1234");

      await lateInvoice("sub_old", "cus_old", "in_late_displaced");
      expect((await paymentsFor("in_late_displaced")).map((p) => p.memberId)).toEqual([survivor]);
    });

    it("a failed Stripe cancel leaves the subscription ids on the merge note and an entry naming them", async () => {
      const survivor = await aMemberWith("live4@example.org", { status: "active", endsAt: new Date(now.getTime() + 100 * DAY) });
      const merged = await aMemberWith("dupe4@example.org", { status: "lapsed", subscriptionId: "sub_stuck" });
      cancelRefusedWith.set("sub_stuck", new Error("Stripe is down"));

      const { mergeMembers } = await import("../../src/services/member-merge.js");
      await mergeMembers(staff, survivor, merged);

      const notes = await db.select().from(schema.memberNotes).where(eq(schema.memberNotes.memberId, survivor));
      expect(notes.some((n) => n.body.includes("sub_stuck"))).toBe(true);
      const entry = (await auditFor(survivor)).find((r) => r.action === "membership.merge_mandate_retrying");
      expect((entry!.detail as { subscriptionId?: string; context?: string }).subscriptionId).toBe("sub_stuck");
      expect((entry!.detail as { context?: string }).context).toBe("merge");
    });

    it("retries after the merge has committed and does not cancel the survivor's subscription", async () => {
      const survivor = await aMemberWith("retry-keep@example.org", { status: "active", subscriptionId: "sub_keep" });
      const merged = await aMemberWith("retry-merge@example.org", { status: "lapsed", subscriptionId: "sub_retry" });
      cancelRefusedWith.set("sub_retry", new Error("Stripe is down"));
      const { mergeMembers } = await import("../../src/services/member-merge.js");
      const { sweepMergeMandates } = await import("../../src/services/merge-mandates.js");
      await mergeMembers(staff, survivor, merged);
      expect((await memberRow(merged))!.mergedIntoId).toBe(survivor);
      expect(cancelled).toEqual([]);
      cancelRefusedWith.clear();
      await sweepMergeMandates();
      expect(cancelled).toEqual([]); // Too soon to retry.
      await Promise.all([sweepMergeMandates(new Date(Date.now() + DAY)), sweepMergeMandates(new Date(Date.now() + DAY))]);
      expect(cancelled).toEqual(["sub_retry"]);
      await sweepMergeMandates(new Date(Date.now() + 2 * DAY));
      expect(cancelled).toEqual(["sub_retry"]);
    });

    it("recovers when the immediate attempt never ran after the merge committed", async () => {
      const survivor = await aMemberWith("crash-keep@example.org", { status: "active" });
      const merged = await aMemberWith("crash-merge@example.org", { status: "lapsed", subscriptionId: "sub_retry" });
      const { mergeMembers } = await import("../../src/services/member-merge.js");
      const mandates = await import("../../src/services/merge-mandates.js");
      const attempt = vi.spyOn(mandates, "attemptMergeMandate").mockRejectedValueOnce(new Error("Process interrupted"));
      try {
        await mergeMembers(staff, survivor, merged);
      } finally {
        attempt.mockRestore();
      }
      expect((await memberRow(merged))!.mergedIntoId).toBe(survivor);
      expect(retrieved).not.toContain("sub_retry");
      await mandates.sweepMergeMandates();
      expect(cancelled).toEqual(["sub_retry"]);
    });

    it("a retry leaves a subscription that now belongs to a current membership alone", async () => {
      const survivor = await aMemberWith("protect-keep@example.org", { status: "active", subscriptionId: "sub_keep" });
      const merged = await aMemberWith("protect-merge@example.org", { status: "lapsed", subscriptionId: "sub_retry" });
      cancelRefusedWith.set("sub_retry", new Error("Stripe is down"));
      const { mergeMembers } = await import("../../src/services/member-merge.js");
      const { sweepMergeMandates } = await import("../../src/services/merge-mandates.js");
      await mergeMembers(staff, survivor, merged);
      cancelRefusedWith.clear();
      beforeSubscriptionRead = async (id) => {
        if (id === "sub_retry") await db.update(schema.memberships).set({ stripeSubscriptionId: id }).where(eq(schema.memberships.memberId, survivor));
      };
      await sweepMergeMandates(new Date(Date.now() + DAY));
      expect(cancelled).toEqual([]);
      expect((await auditFor(survivor)).some((r) => r.action === "membership.merge_mandate_protected")).toBe(true);
    });

    it("a subscription already cancelled since the first attempt is finished without another cancellation", async () => {
      const survivor = await aMemberWith("already-keep@example.org", { status: "active" });
      const merged = await aMemberWith("already-merge@example.org", { status: "lapsed", subscriptionId: "sub_retry" });
      cancelRefusedWith.set("sub_retry", new Error("Stripe is down"));
      const { mergeMembers } = await import("../../src/services/member-merge.js");
      const { sweepMergeMandates } = await import("../../src/services/merge-mandates.js");
      await mergeMembers(staff, survivor, merged);
      cancelRefusedWith.clear();
      subs.set("sub_retry", { status: "canceled" });
      await sweepMergeMandates(new Date(Date.now() + DAY));
      await sweepMergeMandates(new Date(Date.now() + 2 * DAY));
      expect(cancelled).toEqual([]);
      expect(retrieved.filter((id) => id === "sub_retry")).toHaveLength(2);
    });

    it("stops after five attempts, with a staff notification that cannot issue a refund", async () => {
      const survivor = await aMemberWith("exhaust-keep@example.org", { status: "active" });
      const merged = await aMemberWith("exhaust-merge@example.org", { status: "lapsed", subscriptionId: "sub_retry" });
      cancelRefusedWith.set("sub_retry", new Error("Stripe is down"));
      const { mergeMembers } = await import("../../src/services/member-merge.js");
      const { sweepMergeMandates } = await import("../../src/services/merge-mandates.js");
      const { listNotifications, updateNotification } = await import("../../src/services/notifications.js");
      const alerts = await import("../../src/services/stripe-held-payment-notice.js");
      const alert = vi.spyOn(alerts, "sendMandateRoleAlert").mockResolvedValue(undefined);
      try {
        await mergeMembers(staff, survivor, merged);
        expect(alert).not.toHaveBeenCalled();
        expect((await listNotifications(staff)).items.some((item) => item.title === "Old subscription needs review")).toBe(false);
        for (let i = 1; i <= 6; i++) await sweepMergeMandates(new Date(Date.now() + i * DAY));
        expect(alert).toHaveBeenCalledExactlyOnceWith("membership", "treasurer");
      } finally {
        alert.mockRestore();
      }
      expect(retrieved.filter((id) => id === "sub_retry")).toHaveLength(5);
      const notices = (await listNotifications(staff)).items.filter((item) => item.title === "Old subscription needs review");
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({ state: "attention", stripeRef: "sub_retry" });
      expect(notices[0]!.canRefund).toBeFalsy();
      await expect(updateNotification(staff, { id: notices[0]!.id, version: notices[0]!.version, action: "refund" })).rejects.toThrow(/cannot be refunded/);
    });

    it("the mirror: the merged record holds the current membership, the survivor's spared subscription is ended", async () => {
      const survivor = await aMemberWith("keep5@example.org", { status: "lapsed", subscriptionId: "sub_spared", subStatus: "past_due" });
      const merged = await aMemberWith("live5@example.org", { status: "active", subscriptionId: "sub_live", endsAt: new Date(now.getTime() + 100 * DAY) });

      const { mergeMembers } = await import("../../src/services/member-merge.js");
      await mergeMembers(staff, survivor, merged);

      expect(cancelled).toEqual(["sub_spared"]);
    });

    // The first invoice names the merged record in its subscription metadata and
    // its Session is refused: whichever arrives first, one entry, no activation,
    // the subscription ended, the money recorded against the survivor.
    it.each([["invoice first", true], ["Session first", false]])("a payment on a merged-away record is filed for refund, not activated (%s)", async (_label, invoiceFirst) => {
      const survivor = await aMemberWith("live6@example.org", { status: "active", endsAt: new Date(now.getTime() + 100 * DAY) });
      const merged = await aMemberWith("dupe6@example.org", { status: "lapsed" });
      const { mergeMembers } = await import("../../src/services/member-merge.js");
      await mergeMembers(staff, survivor, merged);
      const before = (await membershipRows(survivor))[0]!;
      subs.set("sub_ghost", { status: "active" });

      const invoice = () =>
        stripe.applySettlement({
          kind: "renew_membership",
          subscriptionId: "sub_ghost",
          customerId: "cus_g",
          currentPeriodEnd: new Date(now.getTime() + 365 * DAY),
          invoiceId: "in_ghost",
          billingReason: "subscription_create",
          amountPaidPennies: 5000,
          subscriptionMemberId: merged,
          subscriptionTierId: tierId,
        });
      const session = () => stripe.applySettlement({ kind: "activate_membership", subscriptionId: "sub_ghost", customerId: "cus_g", memberId: merged, tierId, rejoinMemberId: null, rejoinMarketingOptIn: false });
      if (invoiceFirst) {
        await invoice();
        await session();
      } else {
        await session();
        await invoice();
      }

      const [after] = await membershipRows(survivor);
      expect(after!.stripeSubscriptionId).toBeNull();
      expect(after!.currentPeriodEnd?.getTime()).toBe(before.currentPeriodEnd?.getTime());
      expect((await memberRow(survivor))!.stripeCustomerId).toBeNull();
      expect(await membershipRows(merged)).toHaveLength(0);
      expect((await auditFor(merged)).filter((r) => r.action === "membership.archived_payment")).toHaveLength(1);
      expect(cancelled).toEqual(["sub_ghost"]);
      expect((await paymentsFor("in_ghost")).map((p) => p.memberId)).toEqual([survivor]);
    });

    it("a replayed Session for a record merged since it paid leaves the survivor's live subscription alone", async () => {
      // M paid and is active on sub_live; M is then merged into S (the mirror
      // case), so the row and the subscription move to S.
      const survivor = await aMemberWith("keep11@example.org", { status: "lapsed" });
      const merged = await aMemberWith("live11@example.org", { status: "active", subscriptionId: "sub_live", endsAt: new Date(now.getTime() + 100 * DAY) });
      const { mergeMembers } = await import("../../src/services/member-merge.js");
      await mergeMembers(staff, survivor, merged);
      cancelled.length = 0;
      const before = (await membershipRows(survivor)).find((r) => r.stripeSubscriptionId === "sub_live")!;

      await stripe.applySettlement({ kind: "activate_membership", subscriptionId: "sub_live", customerId: "cus_l", memberId: merged, tierId, rejoinMemberId: null, rejoinMarketingOptIn: false });

      expect((await auditFor(merged)).filter((r) => r.action === "membership.archived_payment")).toHaveLength(0);
      expect(cancelled).toEqual([]);
      const after = (await membershipRows(survivor)).find((r) => r.id === before.id)!;
      expect(after.status).toBe("active");
      expect(after.stripeSubscriptionId).toBe("sub_live");
    });

    it("a first invoice naming a merged-away record is not adopted even when the merge put its customer on the survivor", async () => {
      const survivor = await aMemberWith("live12@example.org", { status: "active", endsAt: new Date(now.getTime() + 100 * DAY) });
      const merged = await aMemberWith("dupe12@example.org", { status: "lapsed" });
      const { mergeMembers } = await import("../../src/services/member-merge.js");
      await mergeMembers(staff, survivor, merged);
      await db.update(schema.members).set({ stripeCustomerId: "cus_moved" }).where(eq(schema.members.id, survivor));

      await stripe.applySettlement({
        kind: "renew_membership",
        subscriptionId: "sub_nope",
        customerId: "cus_moved",
        currentPeriodEnd: new Date(now.getTime() + 365 * DAY),
        invoiceId: "in_nope",
        billingReason: "subscription_create",
        amountPaidPennies: 5000,
        subscriptionMemberId: merged,
        subscriptionTierId: tierId,
      });

      expect((await membershipRows(survivor))[0]!.stripeSubscriptionId).toBeNull();
      expect((await paymentsFor("in_nope")).map((p) => p.memberId)).toEqual([survivor]);
    });

    describe("open membership Checkouts at merge", () => {
      const openFor = async (memberId: string, sessionId: string, session: Record<string, unknown> = { id: sessionId, status: "open" }) => {
        sessionsHeld.set(sessionId, session);
        await db.update(schema.members).set({ membershipCheckoutSessionId: sessionId }).where(eq(schema.members.id, memberId));
      };
      const merge = async (survivor: string, merged: string) => (await import("../../src/services/member-merge.js")).mergeMembers(staff, survivor, merged);

      it("closes the merged record's open Checkout", async () => {
        const survivor = await aMemberWith("live7@example.org", { status: "active", endsAt: new Date(now.getTime() + 100 * DAY) });
        const merged = await aMemberWith("dupe7@example.org", { status: "lapsed" });
        await openFor(merged, "cs_merged_open");

        await merge(survivor, merged);

        expect(expired).toEqual(["cs_merged_open"]);
      });

      it("the mirror: when the merged record is the current one, the survivor's open Checkout is closed too", async () => {
        const survivor = await aMemberWith("keep8@example.org", { status: "lapsed" });
        const merged = await aMemberWith("live8@example.org", { status: "active", endsAt: new Date(now.getTime() + 100 * DAY) });
        await openFor(survivor, "cs_survivor_open");

        await merge(survivor, merged);

        expect(expired).toEqual(["cs_survivor_open"]);
      });

      it("refuses the merge, changing nothing, when Stripe cannot close the page", async () => {
        const survivor = await aMemberWith("live9@example.org", { status: "active", endsAt: new Date(now.getTime() + 100 * DAY) });
        const merged = await aMemberWith("dupe9@example.org", { status: "lapsed" });
        await openFor(merged, "cs_stuck");
        expireRefusedWith.set("cs_stuck", new Error("Stripe is down"));

        await expect(merge(survivor, merged)).rejects.toThrow(/could not be reached/);

        expect((await memberRow(merged))!.deletedAt).toBeNull();
        expect(await membershipRows(merged)).toHaveLength(1);
      });

      it("a paid Checkout is settled first, so the merge sees two current memberships and refuses", async () => {
        const survivor = await aMemberWith("live10@example.org", { status: "active", endsAt: new Date(now.getTime() + 100 * DAY) });
        const merged = await aMemberWith("dupe10@example.org", { status: "lapsed" });
        await openFor(merged, "cs_paid", { id: "cs_paid", status: "complete", mode: "subscription", payment_status: "paid", subscription: "sub_paid", customer: "cus_p", metadata: { memberId: merged, tierId }, amount_total: 5000, currency: "gbp", created: Math.floor(Date.now() / 1000) });

        await expect(merge(survivor, merged)).rejects.toThrow(/Both records hold a current membership/);

        expect((await memberRow(merged))!.deletedAt).toBeNull();
      });
    });

    it("never cancels the survivor's own subscription", async () => {
      const survivor = await aMemberWith("live2@example.org", { status: "active", subscriptionId: "sub_mine", endsAt: new Date(now.getTime() + 100 * DAY) });
      const merged = await aMemberWith("dupe2@example.org", { status: "lapsed", subscriptionId: "sub_theirs" });

      const { mergeMembers } = await import("../../src/services/member-merge.js");
      await mergeMembers(staff, survivor, merged);

      expect(cancelled).toEqual(["sub_theirs"]);
    });
  });

  // ── 4. The backstop ────────────────────────────────────────────────────────

  describe("🛑 the backstop, which should never fire", () => {
    /**
     * The exact shape that wedged the webhook: an OLDER row still holding a
     * subscription id, and a NEWER row that is the member's live membership.
     * History made these before any of the prevention above existed, and
     * prevention cannot reach backwards.
     */
    async function aSupersededRow(email: string) {
      const [m] = await db.insert(schema.members).values({ email, firstName: "Sup", lastName: "Erseded" }).returning();
      await db
        .insert(schema.memberships)
        .values({ memberId: m!.id, tierId, status: "lapsed", renewalType: "auto", stripeSubscriptionId: "sub_old", createdAt: new Date("2020-01-01") });
      await db
        .insert(schema.memberships)
        .values({ memberId: m!.id, tierId, status: "active", renewalType: "auto", stripeSubscriptionId: "sub_current", createdAt: new Date("2024-01-01") });
      return m!.id;
    }

    const lateInvoiceOn = (subscriptionId: string) =>
      stripe.applySettlement({
        kind: "renew_membership",
        subscriptionId,
        currentPeriodEnd: new Date(now.getTime() + 365 * DAY),
        invoiceId: "in_late",
        billingReason: "subscription_cycle",
        amountPaidPennies: 5000,
      });

    it("🛑 ignores the payment instead of THROWING, which is what stops Stripe retrying for three days", async () => {
      const id = await aSupersededRow("wedged@example.org");

      // Before this existed, the update tried to flip the old row to `active`
      // while the newer one already was, hit `memberships_one_active_per_member`
      // and threw. The route turns a throw into a 500, Stripe reads 500 as
      // "retry", and it redelivers for three days — every attempt failing
      // identically, because nothing about the data changes in between.
      const res = await lateInvoiceOn("sub_old");

      expect(res.changed).toBe(0);
      // Untouched, both of them.
      const rows = await membershipRows(id);
      expect(rows.filter((r) => r.status === "active")).toHaveLength(1);
      expect(rows.find((r) => r.status === "active")!.stripeSubscriptionId).toBe("sub_current");
    });

    it("files it as the alarm it is, naming the subscription that should not have charged", async () => {
      const id = await aSupersededRow("alarm@example.org");

      await lateInvoiceOn("sub_old");

      const entry = (await auditFor(id)).find((r) => r.action === "membership.superseded_mandate_payment");
      expect(entry).toBeTruthy();
      expect((entry!.detail as { subscriptionId?: string }).subscriptionId).toBe("sub_old");
      expect(entry!.actorId).toBeNull();
      expect(entry!.subjectLabel).toBe("Sup Erseded");
    });

    it("🛑 leaves an ordinary renewal completely alone", async () => {
      const id = await aSupersededRow("ordinary@example.org");

      // The SAME member, on the subscription that IS their membership. A
      // backstop that caught this would break every renewal in the Society.
      const res = await lateInvoiceOn("sub_current");

      expect(res.changed).toBe(1);
      expect((await auditFor(id)).some((r) => r.action === "membership.superseded_mandate_payment")).toBe(false);
      const [row] = await db
        .select()
        .from(schema.memberships)
        .where(and(eq(schema.memberships.memberId, id), eq(schema.memberships.stripeSubscriptionId, "sub_current")));
      expect(row!.status).toBe("active");
    });

    it("catches a resume by the same route, since it flips a row to active too", async () => {
      const id = await aSupersededRow("resumed@example.org");

      const res = await stripe.applySettlement({ kind: "resume_membership", subscriptionId: "sub_old" });

      expect(res.changed).toBe(0);
      expect((await auditFor(id)).some((r) => r.action === "membership.superseded_mandate_payment")).toBe(true);
    });
  });

  // ── 5. The echo ────────────────────────────────────────────────────────────

  /**
   * 🛑 EVERY CANCEL ABOVE COMES BACK AS A WEBHOOK, and the rule that ends
   * mandates therefore feeds its own settlement.
   *
   * `cancelOneMandate` calls `subscriptions.cancel`, and Stripe answers with
   * `customer.subscription.deleted` — which plans to `cancel_membership` and
   * arrives back naming the subscription Harbour has just ended. It matched on
   * the subscription id alone, so it rewrote whatever row still carried that id.
   *
   * Nobody loses access to anything: `cancelAt` here is only ever now or earlier.
   * What is destroyed is the RECORD OF WHY a membership ended — `deriveEnded`
   * (lib/member-status.ts), the segment builder and the CSV exports all
   * distinguish a membership that ran out from one the member ended, and a
   * lapsed row silently relabelled `cancelled` reads exactly like the latter.
   * That is the kind of corruption nothing downstream can detect, which is why
   * it is tested here rather than left to the reports to notice.
   */
  describe("🛑 the cancel comes back as an event, and must not rewrite the history that caused it", () => {
    const deletedEventFor = (subscriptionId: string) => stripe.applySettlement({ kind: "cancel_membership", subscriptionId, cancelAt: now });

    it("a lapsed membership stays LAPSED when Stripe echoes the cancel back", async () => {
      const id = await aMemberWith("ran-out@example.org", { status: "lapsed", subscriptionId: "sub_ended" });

      const res = await deletedEventFor("sub_ended");

      expect(res.changed).toBe(0);
      const [row] = await membershipRows(id);
      expect(row!.status).toBe("lapsed");
      expect(row!.cancelAt).toBeNull();
    });

    it("🛑 end to end: the lapse job cancels the mandate, and the echo leaves the reason intact", async () => {
      // The real sequence, not a hand-built settlement: this is the one the wave
      // introduced, and it fires on every membership the nightly job lapses.
      const id = await aMemberWith("swept-then-echoed@example.org", {
        status: "active",
        subscriptionId: "sub_swept",
        endsAt: new Date(now.getTime() - 45 * DAY),
      });

      await lapse.runLapseMemberships({ now, graceDaysOverride: 30, force: true });
      expect(cancelled).toEqual(["sub_swept"]);
      await deletedEventFor("sub_swept");

      const [row] = await membershipRows(id);
      expect(row!.status).toBe("lapsed");
    });

    it("🛑 a member who actually cancels still gets recorded as cancelled", async () => {
      // The guard must not swallow the event it exists for. An active membership
      // whose subscription is deleted in Stripe is a real cancellation.
      const id = await aMemberWith("ended-it@example.org", { status: "active", subscriptionId: "sub_theirs" });

      const res = await deletedEventFor("sub_theirs");

      expect(res.changed).toBe(1);
      const [row] = await membershipRows(id);
      expect(row!.status).toBe("cancelled");
      expect(row!.cancelAt?.toISOString()).toBe(now.toISOString());
    });

    it("🛑 the period a member already paid for survives the deletion that follows", async () => {
      // Two events for ONE cancellation, weeks apart. `customer.subscription.updated`
      // with `cancel_at_period_end` writes `cancelled` with `cancelAt` = the end of
      // the period they bought; the `deleted` event that follows carries
      // `canceled_at` — the day they ASKED — and must not overwrite it, which would
      // shorten the record of what they had paid for by the length of the notice.
      const paidUntil = new Date(now.getTime() + 300 * DAY);
      const id = await aMemberWith("notice@example.org", { status: "active", subscriptionId: "sub_notice" });

      await stripe.applySettlement({ kind: "cancel_membership", subscriptionId: "sub_notice", cancelAt: paidUntil });
      await stripe.applySettlement({ kind: "cancel_membership", subscriptionId: "sub_notice", cancelAt: now });

      const [row] = await membershipRows(id);
      expect(row!.cancelAt?.toISOString()).toBe(paidUntil.toISOString());
    });
  });
  // ── 4. Erasure ─────────────────────────────────────────────────────────────

  describe("erasing a person ends what Stripe holds for them", () => {
    const staff = async () => {
      const [s] =
        (await db.select().from(schema.members).where(eq(schema.members.email, "erasing-staff@example.org"))).length > 0
          ? await db.select().from(schema.members).where(eq(schema.members.email, "erasing-staff@example.org"))
          : await db.insert(schema.members).values({ email: "erasing-staff@example.org", firstName: "St", lastName: "Aff" }).returning();
      return { id: s!.id, role: "superadmin" as const };
    };
    const lapsedWith = async (email: string, subStatus: string) => {
      const id = await aMemberWith(email, { status: "lapsed", subscriptionId: `sub_${subStatus}`, subStatus });
      await db.update(schema.members).set({ stripeCustomerId: `cus_${subStatus}` }).where(eq(schema.members.id, id));
      return id;
    };

    it.each(["past_due", "unpaid", "active"])("🛑 ends a %s subscription lapse spared, and deletes the customer", async (subStatus) => {
      const id = await lapsedWith(`erase-${subStatus}@example.org`, subStatus);
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: true });

      expect(subs.get(`sub_${subStatus}`)!.status).toBe("canceled");
      expect(customersDeleted).toEqual([`cus_${subStatus}`]);
      expect(await memberRow(id)).toBeUndefined();
    });

    it("🛑 erases nothing when Stripe will not end the subscription, and says so", async () => {
      const id = await lapsedWith("erase-refused@example.org", "past_due");
      cancelRefusedWith.set("sub_past_due", new Error("Stripe is having a bad night"));
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "stripe" });
      expect(await memberRow(id)).toBeDefined();
      expect(customersDeleted).toEqual([]);
    });

    it("🛑 erases nothing when Stripe will not delete the customer", async () => {
      const id = await lapsedWith("erase-cust@example.org", "unpaid");
      customerRefusedWith.set("cus_unpaid", new Error("down"));
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "stripe" });
      expect(await memberRow(id)).toBeDefined();
    });

    it("🛑 closes an open membership Checkout, which no membership row records", async () => {
      const id = await aMemberWith("erase-open@example.org", { status: "lapsed" });
      await db.update(schema.members).set({ membershipCheckoutSessionId: "cs_open" }).where(eq(schema.members.id, id));
      sessionsHeld.set("cs_open", { id: "cs_open", status: "open", mode: "subscription" });
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: true });
      expect(expired).toEqual(["cs_open"]);
    });

    it("🛑 erases nothing when Stripe cannot say whether the Checkout is open", async () => {
      const id = await aMemberWith("erase-open2@example.org", { status: "lapsed" });
      await db.update(schema.members).set({ membershipCheckoutSessionId: "cs_unknown" }).where(eq(schema.members.id, id));
      retrieveRefusedWith.set("cs_unknown", new Error("down"));
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "stripe" });
      expect(await memberRow(id)).toBeDefined();
    });

    it("🛑 also ends a subscription and customers Stripe holds under their id that no row names", async () => {
      const id = await lapsedWith("erase-meta@example.org", "past_due");
      subs.set("sub_replaced", { status: "past_due" });
      subsByMember.set(id, [{ id: "sub_replaced", customer: "cus_replaced" }]);
      customersByMember.set(id, ["cus_card_setup"]);
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: true });
      expect([...cancelled].sort()).toEqual(["sub_past_due", "sub_replaced"]);
      expect([...customersDeleted].sort()).toEqual(["cus_card_setup", "cus_past_due", "cus_replaced"]);
    });

    it("🛑 logs and audits a refused customer delete, naming it", async () => {
      const id = await lapsedWith("erase-audit@example.org", "unpaid");
      customerRefusedWith.set("cus_unpaid", new Error("restricted key: customers write"));
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "stripe" });
      const entry = (await auditFor(id)).find((r) => r.action === "membership.erase_stripe");
      expect(entry!.detail).toMatchObject({ subscriptions: [{ id: "sub_unpaid", status: "unpaid" }], failed: { what: "customer", id: "cus_unpaid", error: "restricted key: customers write" } });
      expect(log).toHaveBeenCalled();
      log.mockRestore();
    });

    it("🛑 leaves an audit entry when Stripe ended things and storage then refused, and a second run finishes", async () => {
      const id = await lapsedWith("erase-storage@example.org", "past_due");
      mkdirSync(join(STORAGE, "blocked"), { recursive: true });
      await db.update(schema.members).set({ avatarPath: "blocked" }).where(eq(schema.members.id, id));
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "storage" });
      expect(await memberRow(id)).toBeDefined();
      const entry = (await auditFor(id)).find((r) => r.action === "membership.erase_stripe");
      expect(entry!.detail).toMatchObject({ subscriptions: [{ id: "sub_past_due", status: "past_due" }], customers: ["cus_past_due"] });

      // Second run, the customer already gone: Stripe says so and it counts as done.
      await db.update(schema.members).set({ avatarPath: null }).where(eq(schema.members.id, id));
      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: true });
      expect((await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "member.deleted")))[0]!.detail).toMatchObject({ erased: true });
      log.mockRestore();
    });

    it("🛑 ends a merged duplicate's subscription and customer too", async () => {
      const id = await aMemberWith("erase-keep@example.org", { status: "lapsed" });
      const [dup] = await db
        .insert(schema.members)
        .values({ email: "merged+x@deleted.invalid", firstName: "Mem", lastName: "Ber", deletedAt: new Date(), mergedIntoId: id, stripeCustomerId: "cus_dup" })
        .returning();
      await db.insert(schema.memberships).values({ memberId: dup!.id, tierId, status: "lapsed", renewalType: "auto", stripeSubscriptionId: "sub_dup" });
      subs.set("sub_dup", { status: "past_due" });
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: true });
      expect(cancelled).toEqual(["sub_dup"]);
      expect(customersDeleted).toEqual(["cus_dup"]);
    });

    it("🛑 erases the live and displaced Stripe customers after merging a current duplicate", async () => {
      const survivor = await lapsedWith("erase-displaced@example.org", "past_due");
      const merged = await aMemberWith("erase-current@example.org", { status: "active", endsAt: new Date(Date.now() + 100 * DAY) });
      await db.update(schema.members).set({ stripeCustomerId: "cus_live" }).where(eq(schema.members.id, merged));
      const actor = await staff();
      const { mergeMembers } = await import("../../src/services/member-merge.js");
      await mergeMembers(actor, survivor, merged);
      await db.update(schema.memberships).set({ status: "lapsed", currentPeriodEnd: new Date(Date.now() - DAY) }).where(eq(schema.memberships.memberId, survivor));

      const erase = await import("../../src/services/member-erase.js");
      expect(await erase.eraseMember(actor, survivor, "Mem Ber")).toEqual({ ok: true });
      expect([...customersDeleted].sort()).toEqual(["cus_live", "cus_past_due"]);
    });

    it("🛑 a paid membership Checkout counts as still a member", async () => {
      const id = await aMemberWith("erase-paid@example.org", { status: "lapsed" });
      await db.update(schema.members).set({ membershipCheckoutSessionId: "cs_paid" }).where(eq(schema.members.id, id));
      sessionsHeld.set("cs_paid", { id: "cs_paid", status: "complete", mode: "payment" });
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "still_a_member" });
      expect(await memberRow(id)).toBeDefined();
    });

    /** A payment Harbour's ledger holds, as `invoice.paid` writes it. */
    const recorded = async (memberId: string, invoiceId: string) => {
      await db.insert(schema.contributions).values({ memberId, type: "subscription", amountPennies: 5000, status: "succeeded", source: "stripe", stripeInvoiceId: invoiceId });
    };

    /** Lines of an invoice whose period is still running. */
    const runningLines = () => ({ data: [{ period: { end: Math.floor((Date.now() + 300 * DAY) / 1000) } }] });

    const paidRetry = (subId: string) => {
      const end = Math.floor((Date.now() + 300 * DAY) / 1000);
      subs.set(subId, { status: "active", items: { data: [{ current_period_end: end }] }, latest_invoice: { status: "paid", amount_paid: 5000, lines: { data: [{ period: { end } }] } } });
    };

    it("🛑 a retry that took payment: the office is told to refund, before either webhook arrives", async () => {
      const id = await lapsedWith("erase-race@example.org", "past_due");
      // The retry succeeds at Stripe just before Harbour reads the subscription;
      // Harbour's rows have not changed (the usual order).
      beforeSubscriptionRead = async (sid) => paidRetry(sid);
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toMatchObject({ ok: false, reason: "paid_mid_erase" });
      expect(await memberRow(id)).toBeDefined();
      const owed = (await auditFor(id)).find((r) => r.action === "membership.erase_refund_owed");
      expect(owed!.detail).toMatchObject({ subscriptions: ["sub_past_due"] });
      expect((await memberRow(id))!.stripeCustomerId).toBeNull();
    });

    it("🛑 the same, when both webhooks are applied first and the person reads as not live", async () => {
      const id = await lapsedWith("erase-race2@example.org", "past_due");
      beforeSubscriptionRead = async (sid) => paidRetry(sid);
      // Both events land during the erase: the payment makes the row active,
      // the cancellation writes it cancelled from now.
      customerHook = async () => {
        await db.update(schema.memberships).set({ status: "active", currentPeriodEnd: new Date(Date.now() + 300 * DAY) }).where(eq(schema.memberships.memberId, id));
        await stripe.applySettlement({ kind: "cancel_membership", subscriptionId: "sub_past_due", cancelAt: new Date() });
      };
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toMatchObject({ ok: false, reason: "paid_mid_erase" });
      expect((await auditFor(id)).some((r) => r.action === "membership.erase_refund_owed")).toBe(true);
    });

    it("🛑 detects a retry that pays an older invoice between the subscription read and cancellation", async () => {
      const id = await lapsedWith("erase-old-invoice@example.org", "past_due");
      for (let n = 0; n < 100; n++) await recorded(id, `in_old_${n}`);
      beforeSubscriptionCancel = (sid) => {
        // Stripe reports the latest invoice as open, and an earlier invoice is
        // paid only after the last subscription read. The older invoice could
        // be on a later page than the first hundred, all created more recently.
        const paidAt = Math.floor(Date.now() / 1000);
        invoiceHistory.set(sid, [
          ...Array.from({ length: 100 }, (_, n) => ({ id: `in_old_${n}`, amount_paid: 5000, status_transitions: { paid_at: paidAt - 86400 } })),
          { id: "in_older_retry", amount_paid: 5000, status_transitions: { paid_at: paidAt } },
        ]);
      };
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toMatchObject({ ok: false, reason: "paid_mid_erase" });
      expect(cancelled).toEqual(["sub_past_due"]);
      expect(await memberRow(id)).toBeDefined();
      expect((await auditFor(id)).find((r) => r.action === "membership.erase_refund_owed")!.detail).toEqual({ subscriptions: ["sub_past_due"], invoices: ["in_older_retry"] });
    });

    it("old paid invoices and zero-value invoices during erasure do not create a refund note", async () => {
      const id = await lapsedWith("erase-invoice-history@example.org", "past_due");
      const nowSeconds = Math.floor(Date.now() / 1000);
      const end = nowSeconds + 300 * DAY / 1000;
      subs.set("sub_past_due", { status: "active", items: { data: [{ current_period_end: end }] }, latest_invoice: { status: "paid", amount_paid: 0, lines: { data: [{ period: { end } }] } } });
      invoiceHistory.set("sub_past_due", [
        // Stripe's clock ahead of Harbour's: a recorded payment reads as later.
        { id: "in_old", amount_paid: 5000, status_transitions: { paid_at: nowSeconds + 3600 } },
        { id: "in_zero", amount_paid: 0, status_transitions: { paid_at: nowSeconds } },
      ]);
      await recorded(id, "in_old");
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: true });
      expect((await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "membership.erase_refund_owed"))).length).toBe(0);
    });

    it("🛑 refuses if it cannot read invoices after cancelling the subscription", async () => {
      const id = await lapsedWith("erase-invoice-refusal@example.org", "past_due");
      invoiceReadRefusedWith.set("sub_past_due", new Error("Stripe invoice list timed out"));
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "stripe" });
      expect(cancelled).toEqual(["sub_past_due"]);
      expect(await memberRow(id)).toBeDefined();
      expect(customersDeleted).toEqual([]);
      const failedAttempt = (await auditFor(id)).find((r) => r.action === "membership.erase_stripe")!;
      expect(failedAttempt.detail).toMatchObject({
        subscriptions: [{ id: "sub_past_due", status: "past_due" }],
        failed: { id: "sub_past_due", what: "subscription", error: "Stripe invoice list timed out" },
        paymentScanKnownInvoices: [],
      });
      // Before the retry, the payment's webhook lands and Harbour records it.
      invoiceHistory.set("sub_past_due", [{ id: "in_between", lines: runningLines(), amount_paid: 5000, status_transitions: { paid_at: Math.floor(Date.now() / 1000) } }]);
      await recorded(id, "in_between");
      invoiceReadRefusedWith.clear();
      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toMatchObject({ ok: false, reason: "paid_mid_erase" });
      expect(await memberRow(id)).toBeDefined();
      expect((await auditFor(id)).filter((r) => r.action === "membership.erase_refund_owed")).toHaveLength(1);
      // Once the office has been told, its next attempt can finish.
      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: true });
    });

    it("🛑 a payment from before the erase whose webhook is late, on a slow Stripe clock, stops it once", async () => {
      const id = await lapsedWith("erase-late-webhook@example.org", "past_due");
      invoiceHistory.set("sub_past_due", [{ id: "in_unseen", amount_paid: 5000, status_transitions: { paid_at: Math.floor(Date.now() / 1000) - 3600 } }]);
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toMatchObject({ ok: false, reason: "paid_mid_erase" });
      expect(await memberRow(id)).toBeDefined();
      expect((await auditFor(id)).find((r) => r.action === "membership.erase_refund_owed")!.detail).toEqual({ subscriptions: ["sub_past_due"], invoices: ["in_unseen"] });
      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: true });
    });

    it("🛑 a payment recorded while the erase runs is still named", async () => {
      const id = await lapsedWith("erase-recorded-mid@example.org", "past_due");
      beforeSubscriptionCancel = () => void invoiceHistory.set("sub_past_due", [{ id: "in_mid", lines: runningLines(), amount_paid: 5000, status_transitions: { paid_at: 1 } }]);
      beforeSubscriptionRead = async () => {
        beforeSubscriptionRead = null;
        await recorded(id, "in_mid");
      };
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toMatchObject({ ok: false, reason: "paid_mid_erase" });
    });

    const unseen = (invoiceId: string) => invoiceHistory.set("sub_past_due", [{ id: invoiceId, lines: runningLines(), amount_paid: 5000, status_transitions: { paid_at: 1 } }]);

    /** Stops the next erase at the customer delete, after its cancel. */
    const stopAtCustomer = () => {
      let release = () => {};
      let reached = () => {};
      const there = new Promise<void>((r) => (reached = r));
      const gate = new Promise<void>((r) => (release = r));
      customerHook = () => {
        reached();
        return gate;
      };
      return { there, release: () => release() };
    };

    it("🛑 names an unrecorded payment even when the customer delete then fails", async () => {
      const id = await lapsedWith("erase-paid-and-refused@example.org", "past_due");
      unseen("in_refused");
      customerRefusedWith.set("cus_past_due", new Error("down"));
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "paid_mid_erase", unrecorded: ["in_refused"], running: [] });
      expect(await memberRow(id)).toBeDefined();
      customerRefusedWith.clear();
      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: true });
      log.mockRestore();
    });

    it("🛑 an app that dies after the cancel still names a payment recorded before the retry", async () => {
      const id = await lapsedWith("erase-crash@example.org", "past_due");
      unseen("in_crash");
      const stop = stopAtCustomer();
      const erase = await import("../../src/services/member-erase.js");

      void erase.eraseMember(await staff(), id, "Mem Ber"); // never resumes
      await stop.there;
      await recorded(id, "in_crash");
      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "paid_mid_erase", unrecorded: [], running: ["in_crash"] });
    });

    it("🛑 a second erase started mid-way uses the first one's list", async () => {
      const id = await lapsedWith("erase-twice@example.org", "past_due");
      unseen("in_twice");
      const stop = stopAtCustomer();
      const erase = await import("../../src/services/member-erase.js");

      const first = erase.eraseMember(await staff(), id, "Mem Ber");
      await stop.there;
      await recorded(id, "in_twice");
      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toMatchObject({ reason: "paid_mid_erase", running: ["in_twice"] });
      stop.release();
      expect(await first).toMatchObject({ reason: "paid_mid_erase" });
    });

    it("🛑 a recorded payment for a period still running is named as that, not as unrecorded", async () => {
      const id = await lapsedWith("erase-running@example.org", "past_due");
      const end = Math.floor((Date.now() + 300 * DAY) / 1000);
      subs.set("sub_past_due", { status: "active", items: { data: [{ current_period_end: end }] }, latest_invoice: { id: "in_running", status: "paid", amount_paid: 5000, lines: { data: [{ period: { end } }] } } });
      invoiceHistory.set("sub_past_due", [{ id: "in_running", amount_paid: 5000, status_transitions: { paid_at: 1 } }]);
      await recorded(id, "in_running");
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "paid_mid_erase", unrecorded: [], running: ["in_running"] });
    });

    it("🛑 a cancel that works but throws still names the running payment on the retry", async () => {
      const id = await lapsedWith("erase-cancel-throws@example.org", "past_due");
      subs.set("sub_past_due", { status: "active", items: { data: [{ current_period_end: runningLines().data[0]!.period.end }] }, latest_invoice: { id: "in_throws", status: "paid", amount_paid: 5000, lines: runningLines() } });
      invoiceHistory.set("sub_past_due", [{ id: "in_throws", lines: runningLines(), amount_paid: 5000, status_transitions: { paid_at: 1 } }]);
      await recorded(id, "in_throws");
      beforeSubscriptionCancel = (sid) => {
        beforeSubscriptionCancel = null;
        subs.set(sid, { ...subs.get(sid)!, status: "canceled" });
        throw new Error("the reply timed out");
      };
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "stripe" });
      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "paid_mid_erase", unrecorded: [], running: ["in_throws"] });
      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: true });
      log.mockRestore();
    });

    it("🛑 an abandoned attempt's old list does not call a later recorded payment unrecorded", async () => {
      const id = await lapsedWith("erase-stale@example.org", "past_due");
      invoiceReadRefusedWith.set("sub_past_due", new Error("down"));
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const erase = await import("../../src/services/member-erase.js");
      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "stripe" });
      invoiceReadRefusedWith.clear();

      // Much later: they paid again, Harbour recorded it, and that period is over.
      invoiceHistory.set("sub_past_due", [{ id: "in_later", lines: { data: [{ period: { end: 1 } }] }, amount_paid: 5000, status_transitions: { paid_at: 1 } }]);
      await recorded(id, "in_later");
      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: true });
      log.mockRestore();
    });

    it("🛑 saves the list when Harbour holds no Stripe ids and only the search finds them", async () => {
      const id = await aMemberWith("erase-no-ids@example.org", { status: "lapsed" });
      subs.set("sub_found", { status: "past_due" });
      subsByMember.set(id, [{ id: "sub_found", customer: "cus_found" }]);
      invoiceHistory.set("sub_found", [{ id: "in_found", lines: runningLines(), amount_paid: 5000, status_transitions: { paid_at: 1 } }]);
      const stop = stopAtCustomer();
      const erase = await import("../../src/services/member-erase.js");

      void erase.eraseMember(await staff(), id, "Mem Ber"); // never resumes
      await stop.there;
      await recorded(id, "in_found");
      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "paid_mid_erase", unrecorded: [], running: ["in_found"] });
    });

    it("🛑 a finished erase keeps no list of their invoices in the log", async () => {
      const id = await lapsedWith("erase-scrub@example.org", "past_due");
      await recorded(id, "in_scrubbed");
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: true });
      const entries = await db.select().from(schema.auditLog);
      expect(entries.some((e) => e.action === "membership.erase_scan_started")).toBe(true);
      expect(JSON.stringify(entries.map((e) => e.detail))).not.toContain("in_scrubbed");
    });

    it("🛑 a cancelled subscription that still carries a paid future invoice erases cleanly, with no refund note", async () => {
      const id = await lapsedWith("erase-cancelled-paid@example.org", "canceled");
      const end = Math.floor((Date.now() + 300 * DAY) / 1000);
      subs.set("sub_canceled", { status: "canceled", items: { data: [{ current_period_end: end }] }, latest_invoice: { status: "paid", amount_paid: 5000, lines: { data: [{ period: { end } }] } } });
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: true });
      expect((await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "membership.erase_refund_owed"))).length).toBe(0);
    });

    it("🛑 a failed read of the subscription cancels nothing and refuses, so the erase can be retried", async () => {
      const id = await lapsedWith("erase-readfail@example.org", "past_due");
      beforeSubscriptionRead = async () => {
        beforeSubscriptionRead = null;
        throw new Error("Stripe timed out");
      };
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "stripe" });
      expect(cancelled).toEqual([]);
      expect(await memberRow(id)).toBeDefined();
      // The retry reads fine and finishes.
      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: true });
    });

    it("a membership that turns live mid-erase for a reason Stripe did not report refuses with no refund note", async () => {
      const id = await lapsedWith("erase-dates@example.org", "past_due");
      const row = db.update(schema.memberships).set({ status: "active", currentPeriodEnd: new Date(Date.now() + 300 * DAY) }).where(eq(schema.memberships.memberId, id));
      customerHook = () => row.then(() => undefined);
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "still_a_member" });
      expect((await auditFor(id)).some((r) => r.action === "membership.erase_refund_owed")).toBe(false);
    });

    it("🛑 a live member's open Checkout is left alone: the membership check comes first", async () => {
      const id = await aMemberWith("erase-live@example.org", { status: "active", endsAt: new Date(Date.now() + 300 * DAY) });
      await db.update(schema.members).set({ membershipCheckoutSessionId: "cs_live_open" }).where(eq(schema.members.id, id));
      sessionsHeld.set("cs_live_open", { id: "cs_live_open", status: "open", mode: "subscription" });
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "still_a_member" });
      expect(expired).toEqual([]);
    });

    it("🛑 says Stripe is not connected, not 'try again', when ids are held and there is no key", async () => {
      const id = await lapsedWith("erase-off@example.org", "past_due");
      stripeOff = true;
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "stripe_off" });
      expect(await memberRow(id)).toBeDefined();
    });

    it("🛑 records the Stripe ids that no longer exist in the audit entry", async () => {
      const id = await lapsedWith("erase-gone@example.org", "past_due");
      customersDeleted.push("cus_past_due"); // Stripe says resource_missing
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: true });
      // The erase succeeded, so the subject link is gone: find it by action.
      const entry = (await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "membership.erase_stripe")))[0];
      expect(entry!.detail).toMatchObject({ notFound: ["cus_past_due"] });
    });

    it("🛑 a refusal after Stripe acted clears the customer id it deleted", async () => {
      const id = await lapsedWith("erase-nullid@example.org", "past_due");
      mkdirSync(join(STORAGE, "blocked2"), { recursive: true });
      await db.update(schema.members).set({ avatarPath: "blocked2" }).where(eq(schema.members.id, id));
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "storage" });
      expect((await memberRow(id))!.stripeCustomerId).toBeNull();
      log.mockRestore();
    });

    it("the erase dialog names Stripe for a person with only a subscription id", async () => {
      const id = await aMemberWith("erase-subonly@example.org", { status: "lapsed", subscriptionId: "sub_only" });
      const erase = await import("../../src/services/member-erase.js");

      const inv = await erase.eraseInventory(await staff(), id);
      expect(inv!.deleted.some((d) => d.label.startsWith("Stripe customer"))).toBe(true);
    });

    it("🛑 a paid subscription-mode membership Checkout is settled and counts as still a member", async () => {
      const id = await aMemberWith("erase-paidsub@example.org", { status: "lapsed" });
      await db.update(schema.members).set({ membershipCheckoutSessionId: "cs_paid_sub" }).where(eq(schema.members.id, id));
      subs.set("sub_paid_join", { status: "active", items: { data: [{ current_period_end: Math.floor((Date.now() + 300 * DAY) / 1000) }] } });
      sessionsHeld.set("cs_paid_sub", {
        id: "cs_paid_sub",
        status: "complete",
        mode: "subscription",
        payment_status: "paid",
        subscription: "sub_paid_join",
        customer: "cus_paid_join",
        metadata: { memberId: id, tierId },
        amount_total: 5000,
        currency: "gbp",
        created: Math.floor(Date.now() / 1000),
      });
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "still_a_member" });
      expect((await membershipRows(id)).some((m) => m.status === "active" && m.stripeSubscriptionId === "sub_paid_join")).toBe(true);
      expect(await memberRow(id)).toBeDefined();
    });

    it("treats an expired incomplete subscription as already gone", async () => {
      const id = await lapsedWith("erase-expired@example.org", "incomplete_expired");
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: true });
      expect(cancelled).toEqual([]);
    });
  });
});
