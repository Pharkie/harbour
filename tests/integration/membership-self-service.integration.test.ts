import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * `setOwnAutoRenewal` — the API behind the account page's renewal buttons.
 *
 * 🛑 IT REFUSED EXACTLY THE MEMBER MOST LIKELY TO CALL IT. Once billing is
 * live, switching auto-renewal off arrives as Stripe's `cancel_membership`
 * settlement, which writes `status: "cancelled"` with `cancel_at` = the end of
 * the period already paid for — and `ownBillableMembership` looked only for
 * `active`/`pending`, so the person who had just turned renewal off and came
 * back to turn it on again answered `?membership=error` every time. The lookup
 * now shares the page's predicate (`liveMembership` + `pending`), and resuming
 * a paid-through cancellation reinstates the row — `active`, no end date — the
 * mirror of the `resume_membership` webhook settlement.
 *
 * The rejoin cases are the sharp edge: `memberships_one_active_per_member`
 * forbids two active rows, and a rejoin leaves the old paid-through cancelled
 * row beside the new active one. Selection (newest first) must pick the active
 * row, and the guarded flip must refuse — not throw — if a second active row
 * exists whichever way the ordering fell.
 */
describe.skipIf(!hasDb)("setOwnAutoRenewal accepts every membership the page calls Active (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let membership: typeof import("../../src/services/membership.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let tierId: string;

  beforeAll(async () => {
    db = await getTestDb();
    membership = await import("../../src/services/membership.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" }).returning();
    tierId = tier!.id;
  });

  const d = (s: string) => new Date(s);
  const FUTURE = d("2100-03-12T00:00:00Z");
  const PAST = d("2020-01-05T00:00:00Z");

  const addPerson = async (email: string) => {
    const [m] = await db
      .insert(schema.members)
      .values({ email, firstName: "Lena", lastName: "Prior", postcode: "EC1A 1BB", town: "London" })
      .returning({ id: schema.members.id });
    return { id: m!.id, role: "member" as const };
  };

  const addMembership = async (memberId: string, values: Record<string, unknown>) => {
    const [ms] = await db
      .insert(schema.memberships)
      .values({ memberId, tierId, renewalType: "auto", ...values })
      .returning({ id: schema.memberships.id });
    return ms!.id;
  };

  const rowById = async (id: string) => {
    const [row] = await db
      .select({ status: schema.memberships.status, cancelAt: schema.memberships.cancelAt })
      .from(schema.memberships)
      .where(eq(schema.memberships.id, id));
    return row!;
  };

  describe("a paid-through cancellation (Stripe's cancel_membership shape)", () => {
    it("resumes: the row is reinstated — active, no end date", async () => {
      const actor = await addPerson("resume@example.com");
      const msId = await addMembership(actor.id, { status: "cancelled", cancelAt: FUTURE, currentPeriodEnd: FUTURE });

      expect(await membership.setOwnAutoRenewal(actor, true)).toEqual({ ok: true });
      expect(await rowById(msId)).toEqual({ status: "active", cancelAt: null });
    });

    it("is live on current_period_end alone when Stripe set no cancel_at", async () => {
      const actor = await addPerson("no.cancel.at@example.com");
      const msId = await addMembership(actor.id, { status: "cancelled", cancelAt: null, currentPeriodEnd: FUTURE });

      expect(await membership.setOwnAutoRenewal(actor, true)).toEqual({ ok: true });
      expect(await rowById(msId)).toEqual({ status: "active", cancelAt: null });
    });

    it("pausing again does not invent an active row", async () => {
      const actor = await addPerson("pause.again@example.com");
      const msId = await addMembership(actor.id, { status: "cancelled", cancelAt: FUTURE, currentPeriodEnd: FUTURE });

      expect(await membership.setOwnAutoRenewal(actor, false)).toEqual({ ok: true });
      expect((await rowById(msId)).status).toBe("cancelled");
    });
  });

  describe("after a rejoin — the cancelled row sits beside a new active one", () => {
    it("acts on the active row and leaves the paid-through residue alone", async () => {
      const actor = await addPerson("rejoined@example.com");
      const oldId = await addMembership(actor.id, { status: "cancelled", cancelAt: FUTURE, currentPeriodEnd: FUTURE, createdAt: d("2025-01-01T00:00:00Z") });
      // 🛑 THE NEW ROW CARRIES A `cancel_at`, so the resume under test is a
      // real change. Without one this is the "nothing to resume" case below and
      // is now refused — which would make this test pass or fail for a reason
      // that has nothing to do with the two rows, which is its whole subject.
      const newId = await addMembership(actor.id, { status: "active", cancelAt: FUTURE, currentPeriodEnd: FUTURE, createdAt: d("2026-01-01T00:00:00Z") });

      // Resume must not throw on memberships_one_active_per_member: the newest
      // row is the active one, so only cancelAt moves and only on that row.
      expect(await membership.setOwnAutoRenewal(actor, true)).toEqual({ ok: true });
      expect(await rowById(newId)).toEqual({ status: "active", cancelAt: null });
      expect(await rowById(oldId)).toEqual({ status: "cancelled", cancelAt: FUTURE });

      // And pausing schedules the ACTIVE row's end, not the residue's.
      expect(await membership.setOwnAutoRenewal(actor, false)).toEqual({ ok: true });
      expect(await rowById(newId)).toEqual({ status: "active", cancelAt: FUTURE });
      expect(await rowById(oldId)).toEqual({ status: "cancelled", cancelAt: FUTURE });
    });

    it("refuses rather than violating the one-active index when the cancelled row is newer", async () => {
      // Not reachable through the app's own flows (activation always makes the
      // newest row), but the guard is what stands between a race — a webhook
      // activating a second row between the read and the write — and a 500
      // from the partial unique index. Arrange the ordering that forces the
      // flip to target the cancelled row, and the guard must say no.
      const actor = await addPerson("race@example.com");
      const activeId = await addMembership(actor.id, { status: "active", currentPeriodEnd: FUTURE, createdAt: d("2025-01-01T00:00:00Z") });
      const cancelledId = await addMembership(actor.id, { status: "cancelled", cancelAt: FUTURE, currentPeriodEnd: FUTURE, createdAt: d("2026-01-01T00:00:00Z") });

      expect(await membership.setOwnAutoRenewal(actor, true)).toEqual({ ok: false });
      expect((await rowById(cancelledId)).status).toBe("cancelled");
      expect((await rowById(activeId)).status).toBe("active");
    });
  });

  describe("still works as before the widening", () => {
    it("active row: pause schedules the period end, resume clears it", async () => {
      const actor = await addPerson("plain.active@example.com");
      const msId = await addMembership(actor.id, { status: "active", currentPeriodEnd: FUTURE });

      expect(await membership.setOwnAutoRenewal(actor, false)).toEqual({ ok: true });
      expect(await rowById(msId)).toEqual({ status: "active", cancelAt: FUTURE });
      expect(await membership.setOwnAutoRenewal(actor, true)).toEqual({ ok: true });
      expect(await rowById(msId)).toEqual({ status: "active", cancelAt: null });
    });

    it("pending row: resume is REFUSED, and it certainly does not promote it to active", async () => {
      // Activation is the webhook's job, on payment. Answering `{ ok: true }`
      // here would report success for a write that changed nothing, which is the
      // defect below.
      const actor = await addPerson("pending@example.com");
      const msId = await addMembership(actor.id, { status: "pending" });

      expect(await membership.setOwnAutoRenewal(actor, true)).toEqual({ ok: false, reason: "no_subscription" });
      expect(await rowById(msId)).toEqual({ status: "pending", cancelAt: null });
    });
  });

  /**
   * 🛑 A RESUME THAT WOULD CHANGE NOTHING IS REFUSED, or the member's dashboard
   * claims something false.
   *
   * Every membership the WordPress import creates is `manual` with no
   * subscription and no card. Resuming one would write `cancel_at = null` over
   * a null, tell Stripe nothing (there is no subscription id), and redirect to
   * a flash reading "Auto-renewal is back on." above a card that still said
   * "Off — won't renew". The account page does not draw that button, so what
   * reaches the service is a hand-made POST or a stale form — and it must not
   * report success.
   *
   * The test is "would this write change anything", not "is there a
   * subscription": the two cases below are the pair that distinguishes them.
   */
  describe("nothing to resume", () => {
    it("refuses a manual membership with no subscription and no cancel_at", async () => {
      const actor = await addPerson("migrated@example.com");
      const msId = await addMembership(actor.id, { status: "active", renewalType: "manual", currentPeriodEnd: FUTURE });

      expect(await membership.setOwnAutoRenewal(actor, true)).toEqual({ ok: false, reason: "no_subscription" });
      expect(await rowById(msId)).toEqual({ status: "active", cancelAt: null });
    });

    it("still ALLOWS the resume that clears a real cancel_at, with no Stripe behind it", async () => {
      // A local flip is a real change: it is what makes the review build
      // demonstrate the UX, and refusing it would strand a member who had
      // genuinely switched renewal off.
      const actor = await addPerson("switched.off@example.com");
      const msId = await addMembership(actor.id, { status: "active", renewalType: "manual", cancelAt: FUTURE, currentPeriodEnd: FUTURE });

      expect(await membership.setOwnAutoRenewal(actor, true)).toEqual({ ok: true });
      expect(await rowById(msId)).toEqual({ status: "active", cancelAt: null });
    });

    it("never refuses turning it OFF — that writes a real date", async () => {
      const actor = await addPerson("turning.off@example.com");
      const msId = await addMembership(actor.id, { status: "active", renewalType: "manual", currentPeriodEnd: FUTURE });

      expect(await membership.setOwnAutoRenewal(actor, false)).toEqual({ ok: true });
      expect(await rowById(msId)).toEqual({ status: "active", cancelAt: FUTURE });
    });
  });

  describe("negative controls — what the page calls Former member stays refused", () => {
    const refused: Array<[string, Record<string, unknown>]> = [
      ["a cancellation whose paid-for time has run out", { status: "cancelled", cancelAt: PAST, currentPeriodEnd: PAST }],
      ["a cancelled row with no end date at all", { status: "cancelled", cancelAt: null, currentPeriodEnd: null }],
      ["a lapsed membership", { status: "lapsed", currentPeriodEnd: PAST }],
    ];
    it.each(refused)("refuses %s", async (_label, values) => {
      const actor = await addPerson("refused@example.com");
      const msId = await addMembership(actor.id, values);
      const before = await rowById(msId);

      expect(await membership.setOwnAutoRenewal(actor, true)).toEqual({ ok: false });
      expect(await membership.setOwnAutoRenewal(actor, false)).toEqual({ ok: false });
      expect(await rowById(msId)).toEqual(before);
    });

    it("refuses a person with no membership at all", async () => {
      const actor = await addPerson("none@example.com");
      expect(await membership.setOwnAutoRenewal(actor, true)).toEqual({ ok: false });
    });
  });
});
