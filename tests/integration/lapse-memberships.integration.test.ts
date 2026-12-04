import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// THE MEMBERSHIP LIFECYCLE'S `active → lapsed` STEP.
//
// Without this job nothing in Harbour lapses a membership on its own: the
// status only arrives from the WordPress import or a staff member changing
// the dropdown, and everything downstream that asks "is this person still a
// member" waits on an answer nobody produces.
//
// The two dangers:
//  · Reading a NULL end date as "expired long ago" would lapse the active
//    memberships that have no end date — every one an honorary or comped
//    member the Society granted indefinitely.
//  · Running while Stripe is dormant would lapse everyone whose date passed
//    because nothing can rebill them.

describe.skipIf(!hasDb)("lapsing overdue memberships (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/lapse-memberships.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let tierId: string;

  const DAY = 24 * 3600 * 1000;
  const now = new Date("2026-08-17T12:00:00Z");

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/lapse-memberships.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [t] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
  });

  /** A member holding one active membership ending `endsAt`. */
  const member = async (email: string, endsAt: Date | null, opts: { honorary?: boolean } = {}) => {
    const [m] = await db
      .insert(schema.members)
      .values({ email, firstName: "A", lastName: email.split("@")[0]! })
      .returning({ id: schema.members.id });
    // Honorary membership = a tier that bills nothing, which is the live fact
    // the exemption reads (lib/membership-tiers.ts). It replaced a stored
    // never_auto_archive flag that only the WP importer ever wrote.
    let tier = tierId;
    if (opts.honorary) {
      const [t] = await db
        .insert(schema.membershipTiers)
        .values({ slug: `honorary-${email.split("@")[0]!}`, name: "Honorary", pricePennies: 0, billingInterval: "" })
        .returning({ id: schema.membershipTiers.id });
      tier = t!.id;
    }
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier, status: "active", currentPeriodEnd: endsAt });
    return m!.id;
  };
  const statusOf = async (memberId: string) =>
    (await db.select({ status: schema.memberships.status }).from(schema.memberships).where(eq(schema.memberships.memberId, memberId)))[0]?.status;

  it("lapses a membership whose end date is past the grace period", async () => {
    const id = await member("overdue@example.org", new Date(now.getTime() - 45 * DAY));
    const report = await svc.runLapseMemberships({ now, graceDaysOverride: 30, force: true });
    expect(report.lapsed).toBe(1);
    expect(await statusOf(id)).toBe("lapsed");
  });

  it("leaves a member alone while they are still inside the grace period", async () => {
    // Late paying is not the same as gone: a membership a few days past its
    // end date is usually a payment on its way.
    const id = await member("recent@example.org", new Date(now.getTime() - 5 * DAY));
    const report = await svc.runLapseMemberships({ now, graceDaysOverride: 30, force: true });
    expect(report.lapsed).toBe(0);
    expect(report.skipped.withinGrace).toBe(1);
    expect(await statusOf(id)).toBe("active");
  });

  it("🛑 NEVER lapses an indefinite membership — a missing end date is not an expired one", async () => {
    // All 7 active memberships without an end date on prod are honorary or
    // comped. Reading NULL as "expired long ago" revokes exactly the
    // memberships the Society granted for life.
    const id = await member("honorary@example.org", null);
    const report = await svc.runLapseMemberships({ now, graceDaysOverride: 30, force: true });
    expect(report.lapsed).toBe(0);
    expect(report.skipped.noEndDate).toBe(1);
    expect(await statusOf(id)).toBe("active");
  });

  it("never lapses an honorary membership, even with an end date long past", async () => {
    // A membership that bills nothing was granted, not sold — there is no
    // renewal to miss. Read from the TIER rather than a per-member flag, which
    // is what the flag it replaced kept getting wrong.
    const id = await member("life@example.org", new Date(now.getTime() - 400 * DAY), { honorary: true });
    const report = await svc.runLapseMemberships({ now, graceDaysOverride: 30, force: true });
    expect(report.lapsed).toBe(0);
    expect(report.skipped.exempt).toBe(1);
    expect(await statusOf(id)).toBe("active");
  });

  it("🛑 DOES NOTHING AT ALL while Stripe is dormant", async () => {
    // Nothing renews with billing off, so every membership reaching its end
    // date would be marked lapsed for want of a payment route rather than for
    // want of a member. The test suite has no STRIPE_SECRET_KEY, so this is the
    // real gate rather than a simulated one.
    const id = await member("overdue2@example.org", new Date(now.getTime() - 400 * DAY));
    const report = await svc.runLapseMemberships({ now, graceDaysOverride: 30 });
    expect(report.ranWhileDormant).toBe(true);
    expect(report.lapsed).toBe(0);
    expect(await statusOf(id), "a live membership must survive a dormant run").toBe("active");
  });

  it("writes an audit row for each lapse, so a status never changes unexplained", async () => {
    await member("audited@example.org", new Date(now.getTime() - 45 * DAY));
    await svc.runLapseMemberships({ now, graceDaysOverride: 30, force: true });
    const rows = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "membership.lapsed"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actorId, "the job has no actor, and should say so").toBeNull();
  });

  it("previews who would go without changing anything", async () => {
    const id = await member("preview@example.org", new Date(now.getTime() - 45 * DAY));
    await member("safe@example.org", new Date(now.getTime() - 5 * DAY));
    const preview = await svc.previewLapseMemberships({ now, graceDaysOverride: 30 });
    expect(preview).toHaveLength(1);
    expect(preview[0]?.name).toContain("preview");
    expect(await statusOf(id), "a preview must not write").toBe("active");
  });
});
