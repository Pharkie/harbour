import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The reconciler: the thing that records membership history without being called
// from the fifteen places `memberships` is written.
//
// The bug these exist to prevent is not a crash. It is a chart that looks right
// and isn't — which is exactly what the first working version produced: it dated
// periods from `memberships.started_at` (1991, in the seed), pulled the coverage
// marker back with them, and cheerfully reported 611 members in September 2025.
// Those were today's members backdated, with every leaver missing.

describe.skipIf(!hasDb)("membership history (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/membership-history.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let asc: typeof import("drizzle-orm").asc;
  let tierId: string;

  const addMember = async (email: string) => {
    const [m] = await db.insert(schema.members).values({ email, firstName: "A", lastName: "B" }).returning({ id: schema.members.id });
    return m!.id;
  };
  const periodsOf = (memberId: string) =>
    db.select().from(schema.membershipPeriods).where(eq(schema.membershipPeriods.memberId, memberId)).orderBy(asc(schema.membershipPeriods.startedAt));
  const addMembership = async (memberId: string, status: "active" | "lapsed", startedAt: Date) => {
    await db.insert(schema.memberships).values({ memberId, tierId, status, startedAt });
  };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/membership-history.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq, asc } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [t] = await db
      .insert(schema.membershipTiers)
      .values({ name: "UK", slug: "uk", pricePennies: 5000 })
      .returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
    // The coverage marker lives on the app_settings row; resetDb() restores it.
  });

  it("opens a period for each active member, dated from their membership", async () => {
    const a = await addMember("a@example.org");
    await addMembership(a, "active", new Date("2026-01-15T00:00:00Z"));

    const r = await svc.reconcileMembershipPeriods(new Date("2026-08-05T00:00:00Z"));
    expect(r.opened).toBe(1);
    const periods = await periodsOf(a);
    expect(periods).toHaveLength(1);
    // From the membership's own start, NOT from when the job happened to run —
    // otherwise the chart records the reconciler's schedule rather than the
    // Society's membership.
    expect(periods[0]!.startedAt.toISOString()).toBe("2026-01-15T00:00:00.000Z");
    expect(periods[0]!.endedAt).toBeNull();
    expect(periods[0]!.source).toBe("harbour");
  });

  it("is idempotent — a second run changes nothing", async () => {
    await addMembership(await addMember("a@example.org"), "active", new Date("2026-01-15T00:00:00Z"));
    const first = await svc.reconcileMembershipPeriods();
    const second = await svc.reconcileMembershipPeriods();
    expect(first.opened).toBe(1);
    expect(second).toMatchObject({ opened: 0, closed: 0 });
  });

  it("closes the period when somebody stops being a member", async () => {
    const a = await addMember("a@example.org");
    await addMembership(a, "active", new Date("2026-01-15T00:00:00Z"));
    await svc.reconcileMembershipPeriods();

    await db.update(schema.memberships).set({ status: "lapsed" }).where(eq(schema.memberships.memberId, a));
    const closedAt = new Date("2026-08-05T12:00:00Z");
    const r = await svc.reconcileMembershipPeriods(closedAt);

    expect(r.closed).toBe(1);
    const periods = await periodsOf(a);
    expect(periods[0]!.endedAt?.toISOString()).toBe(closedAt.toISOString());
  });

  /**
   * 🛑 TENURE MUST NOT STOP ON THE DAY SOMEBODY SWITCHES AUTO-RENEWAL OFF
   * (paid-through counts).
   *
   * Stripe writes `cancelled` the moment the member clicks, with `cancel_at`
   * set to the end of the period already paid for. A reconciler filtering on
   * `status = 'active'` would close their period that night with the reason
   * "no longer active", up to eleven months early. Two things would go wrong
   * at once and neither is visible: the member's own "member since / for N
   * years" on /account would stop counting time they had bought, and the
   * headcount chart would lose them from the month they cancelled rather than
   * the month they left.
   */
  describe("a membership paid through to a future date", () => {
    const RUNS_TO = new Date("2026-12-01T00:00:00Z"); // what they had bought

    const cancelPaidThrough = async (memberId: string) =>
      db.update(schema.memberships).set({ status: "cancelled", cancelAt: RUNS_TO, currentPeriodEnd: RUNS_TO }).where(eq(schema.memberships.memberId, memberId));

    it("keeps the period OPEN while it still has time to run", async () => {
      const a = await addMember("a@example.org");
      await addMembership(a, "active", new Date("2026-01-15T00:00:00Z"));
      await svc.reconcileMembershipPeriods(new Date("2026-02-01T00:00:00Z"));

      await cancelPaidThrough(a);
      // A run the day after they cancelled, and every run for ten months after.
      const r = await svc.reconcileMembershipPeriods(new Date("2026-02-11T00:00:00Z"));

      expect(r.closed).toBe(0);
      const periods = await periodsOf(a);
      expect(periods).toHaveLength(1);
      expect(periods[0]!.endedAt, "closed on the day of the click — ten months of paid-for tenure lost").toBeNull();
    });

    it("closes it on the first run AFTER the paid-for date, not before", async () => {
      const a = await addMember("a@example.org");
      await addMembership(a, "active", new Date("2026-01-15T00:00:00Z"));
      await svc.reconcileMembershipPeriods(new Date("2026-02-01T00:00:00Z"));
      await cancelPaidThrough(a);

      // The night before it runs out: still a member.
      expect(await svc.reconcileMembershipPeriods(new Date("2026-11-30T00:00:00Z"))).toMatchObject({ closed: 0 });
      // The night after: not.
      const closedAt = new Date("2026-12-02T00:00:00Z");
      expect(await svc.reconcileMembershipPeriods(closedAt)).toMatchObject({ closed: 1 });
      const periods = await periodsOf(a);
      expect(periods[0]!.endedAt?.toISOString()).toBe(closedAt.toISOString());
    });

    // The reconciler opens periods too, and a member whose only row is a
    // paid-through cancellation — imported at cut-over, or first seen by the
    // job after they cancelled — must get one.
    it("OPENS a period for somebody first seen while paid through", async () => {
      const a = await addMember("a@example.org");
      await addMembership(a, "active", new Date("2026-01-15T00:00:00Z"));
      await cancelPaidThrough(a); // before the reconciler has ever run for them

      const r = await svc.reconcileMembershipPeriods(new Date("2026-03-01T00:00:00Z"));
      expect(r.opened).toBe(1);
      const periods = await periodsOf(a);
      expect(periods[0]!.startedAt.toISOString()).toBe("2026-01-15T00:00:00.000Z");
      expect(periods[0]!.endedAt).toBeNull();
    });

    // A cancellation with no dates at all says nothing about what was bought,
    // so it is over — the same asymmetry the predicate holds.
    it("closes it for a cancellation carrying no dates", async () => {
      const a = await addMember("a@example.org");
      await addMembership(a, "active", new Date("2026-01-15T00:00:00Z"));
      await svc.reconcileMembershipPeriods(new Date("2026-02-01T00:00:00Z"));

      await db.update(schema.memberships).set({ status: "cancelled" }).where(eq(schema.memberships.memberId, a));
      expect(await svc.reconcileMembershipPeriods(new Date("2026-02-11T00:00:00Z"))).toMatchObject({ closed: 1 });
    });
  });

  it("re-opens a NEW period when a lapsed member rejoins, rather than reviving the old one", async () => {
    // This is the case `memberships` cannot hold, and the reason the table is
    // per-period: 171 of the 1,138 people in WordPress have more than one run.
    const a = await addMember("a@example.org");
    await addMembership(a, "active", new Date("2026-01-15T00:00:00Z"));
    await svc.reconcileMembershipPeriods(new Date("2026-02-01T00:00:00Z"));
    await db.update(schema.memberships).set({ status: "lapsed" }).where(eq(schema.memberships.memberId, a));
    await svc.reconcileMembershipPeriods(new Date("2026-03-01T00:00:00Z"));
    await db.update(schema.memberships).set({ status: "active" }).where(eq(schema.memberships.memberId, a));
    await svc.reconcileMembershipPeriods(new Date("2026-04-01T00:00:00Z"));

    const periods = await periodsOf(a);
    expect(periods).toHaveLength(2);
    expect(periods[0]!.endedAt?.toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(periods[1]!.endedAt).toBeNull();
  });

  it("🛑 does NOT let a Harbour-observed period claim coverage it hasn't got", async () => {
    // THE BUG THIS FILE EXISTS FOR. The member's run started in 2019, but all
    // Harbour knows is who is a member TODAY — it cannot say who was a member in
    // 2019, because the leavers were never recorded. So coverage begins when we
    // started watching, and the report must refuse the earlier months.
    const a = await addMember("a@example.org");
    await addMembership(a, "active", new Date("2019-06-01T00:00:00Z"));
    const now = new Date("2026-08-05T00:00:00Z");
    const r = await svc.reconcileMembershipPeriods(now);

    expect(r.coverageFrom?.toISOString()).toBe(now.toISOString());
    const series = await svc.membershipOverTime("12m", now);
    expect(series.points).toHaveLength(1);
    expect(series.points[0]).toMatchObject({ month: "2026-08", count: 1 });
    expect(series.notes.join(" ")).toContain("not the same as nobody being a member");
  });

  it("lets an IMPORTED period pull coverage back, which is what cut-over does", async () => {
    const a = await addMember("a@example.org");
    await addMembership(a, "active", new Date("2026-01-01T00:00:00Z"));
    const now = new Date("2026-08-05T00:00:00Z");
    await svc.reconcileMembershipPeriods(now);

    // A wp-import row carries a real observed start AND end from WooCommerce.
    await db.insert(schema.membershipPeriods).values({
      memberId: a,
      startedAt: new Date("2026-03-01T00:00:00Z"),
      endedAt: new Date("2026-05-01T00:00:00Z"),
      source: "wp-import",
      sourceRef: "1234",
    });
    const r = await svc.reconcileMembershipPeriods(now);
    expect(r.coverageFrom?.toISOString()).toBe("2026-03-01T00:00:00.000Z");

    const series = await svc.membershipOverTime("12m", now);
    const byMonth = new Map(series.points.map((p) => [p.month, p.count]));
    // Inside the imported run, and outside it.
    expect(byMonth.get("2026-03")).toBe(1);
    expect(byMonth.get("2026-06")).toBe(1); // still a member via the open period
    // March is now reportable; February is not.
    expect(byMonth.has("2026-02")).toBe(false);
  });

  it("counts a member once when two of their periods are adjacent", async () => {
    const a = await addMember("a@example.org");
    await addMembership(a, "active", new Date("2026-01-01T00:00:00Z"));
    const now = new Date("2026-08-05T00:00:00Z");
    await svc.reconcileMembershipPeriods(now);
    await db.insert(schema.membershipPeriods).values({
      memberId: a,
      startedAt: new Date("2026-06-01T00:00:00Z"),
      endedAt: new Date("2026-07-01T00:00:00Z"),
      source: "wp-import",
      sourceRef: "9999",
    });
    const series = await svc.membershipOverTime("12m", now);
    // Two overlapping rows, one person.
    expect(series.points.at(-1)?.count).toBe(1);
  });
});
