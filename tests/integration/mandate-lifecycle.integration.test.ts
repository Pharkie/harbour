import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { and, eq } from "drizzle-orm";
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
const subs = new Map<string, { status: string }>();
const cancelled: string[] = [];
const retrieved: string[] = [];
const cancelRefusedWith = new Map<string, Error>();
const customersDeleted: string[] = [];
/** Run once, just before a customer is deleted (a payment landing mid-erase). */
let customerHook: (() => Promise<void>) | null = null;
/** Subscriptions and customers Stripe holds that name a member in metadata. */
const subsByMember = new Map<string, { id: string; customer: string }[]>();
const customersByMember = new Map<string, string[]>();
const sessions = new Map<string, { status: string; mode: string } | Error>();
const expired: string[] = [];
const customerRefusedWith = new Map<string, Error>();

vi.mock("stripe", () => {
  class FakeStripe {
    static errors = { StripeError: FakeStripeError };
    checkout = {
      sessions: {
        create: async () => ({ id: "cs_fake", url: "https://checkout.stripe.test/s" }),
        retrieve: async (id: string) => {
          const s = sessions.get(id);
          if (!s) throw new FakeStripeError("No such session", "resource_missing");
          if (s instanceof Error) throw s;
          return { id, ...s };
        },
        expire: async (id: string) => {
          expired.push(id);
          return {};
        },
      },
    };
    customers = {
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
    subscriptions = {
      search: async function* ({ query }: { query: string }) {
        for (const s of subsByMember.get(query.split("'")[3]!) ?? []) yield s;
      },
      retrieve: async (id: string) => {
        retrieved.push(id);
        const s = subs.get(id);
        if (!s) throw new FakeStripeError(`No such subscription: ${id}`, "resource_missing");
        return { id, status: s.status };
      },
      cancel: async (id: string) => {
        const refusal = cancelRefusedWith.get(id);
        if (refusal) throw refusal;
        subs.set(id, { status: "canceled" });
        cancelled.push(id);
        return { id, status: "canceled" };
      },
    };
  }
  return { default: FakeStripe };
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
    cancelRefusedWith.clear();
    customersDeleted.length = 0;
    customerHook = null;
    subsByMember.clear();
    customersByMember.clear();
    sessions.clear();
    expired.length = 0;
    customerRefusedWith.clear();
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

    it("cancels a subscription that is plainly live on a lapsed membership", async () => {
      const id = await aMemberWith("gone@example.org", {
        status: "active",
        subscriptionId: "sub_live",
        endsAt: new Date(now.getTime() - 45 * DAY),
      });

      const report = await runLapse();

      expect(report.lapsed).toBe(1);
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
      sessions.set("cs_open", { status: "open", mode: "subscription" });
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: true });
      expect(expired).toEqual(["cs_open"]);
    });

    it("🛑 erases nothing when Stripe cannot say whether the Checkout is open", async () => {
      const id = await aMemberWith("erase-open2@example.org", { status: "lapsed" });
      await db.update(schema.members).set({ membershipCheckoutSessionId: "cs_unknown" }).where(eq(schema.members.id, id));
      sessions.set("cs_unknown", new Error("down"));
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

    it("🛑 a paid membership Checkout counts as still a member", async () => {
      const id = await aMemberWith("erase-paid@example.org", { status: "lapsed" });
      await db.update(schema.members).set({ membershipCheckoutSessionId: "cs_paid" }).where(eq(schema.members.id, id));
      sessions.set("cs_paid", { status: "complete", mode: "payment" });
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "still_a_member" });
      expect(await memberRow(id)).toBeDefined();
    });

    it("🛑 a retry that succeeds while Stripe is being ended makes them a member, and nothing is erased", async () => {
      const id = await lapsedWith("erase-race@example.org", "past_due");
      // The renewal lands as soon as Stripe is asked about the subscription.
      const row = db.update(schema.memberships).set({ status: "active", currentPeriodEnd: new Date(Date.now() + 300 * DAY) }).where(eq(schema.memberships.memberId, id));
      customerHook = () => row.then(() => undefined);
      const erase = await import("../../src/services/member-erase.js");

      expect(await erase.eraseMember(await staff(), id, "Mem Ber")).toEqual({ ok: false, reason: "still_a_member" });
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
