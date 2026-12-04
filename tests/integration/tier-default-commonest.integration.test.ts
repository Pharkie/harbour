import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// "Add a person" opens on the commonest tier, counted from live memberships
// rather than typed into the app as a slug. The test makes STUDENT the
// commonest, so a hard-coded "uk-member" would fail it.
describe.skipIf(!hasDb)("the Add-a-person default follows the member counts (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let membership: typeof import("../../src/services/membership.js");
  let tiersLib: typeof import("../../src/lib/membership-tiers.js");

  const NOW = new Date("2026-09-03T12:00:00Z");
  const FUTURE = new Date("2027-06-01T00:00:00Z");
  const PAST = new Date("2025-06-01T00:00:00Z");

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    membership = await import("../../src/services/membership.js");
    tiersLib = await import("../../src/lib/membership-tiers.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  const tier = async (o: { slug: string; name: string; pricePennies: number; billingInterval?: string | null }) => {
    const [t] = await db
      .insert(schema.membershipTiers)
      .values({ slug: o.slug, name: o.name, pricePennies: o.pricePennies, billingInterval: o.billingInterval === undefined ? "year" : o.billingInterval })
      .returning();
    return t!;
  };

  /** One person on one tier. `filingState` and the dates are the levers the
   *  exclusion cases below pull. */
  let seq = 0;
  const memberOn = async (
    tierId: string,
    o: { status?: "active" | "pending" | "lapsed" | "cancelled"; filingState?: "member" | "archived" | "contact"; cancelAt?: Date; periodEnd?: Date } = {},
  ) => {
    seq += 1;
    const [m] = await db
      .insert(schema.members)
      .values({ email: `p${seq}@ex.com`, fullName: `Person ${seq}`, firstName: "Person", lastName: String(seq), filingState: o.filingState ?? "member" })
      .returning();
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId,
      status: o.status ?? "active",
      startedAt: PAST,
      cancelAt: o.cancelAt ?? null,
      currentPeriodEnd: o.periodEnd ?? FUTURE,
    });
    return m!;
  };

  /** The value the form opens on: the tier list as the API serves it, through
   *  the same rule NewPerson applies. One side of the assertion is the real
   *  loader, the other the real selector. */
  const defaultTier = async () => tiersLib.commonestJoinableTier(await membership.listTierOptions(NOW));

  it("never opens on a granted tier, however many people hold it", async () => {
    // Defaulting to a granted tier would hand somebody free permanent
    // membership by pressing Save, because a £0 tier never expires
    // (`tierNeverExpires`).
    const life = await tier({ slug: "life", name: "Life member", pricePennies: 0, billingInterval: null });
    const uk = await tier({ slug: "uk-member", name: "UK member", pricePennies: 5000 });
    for (let i = 0; i < 20; i++) await memberOn(life.id);
    await memberOn(uk.id);

    expect((await defaultTier())?.slug).toBe("uk-member");
  });

  it("counts the members Harbour calls members, and no others", async () => {
    // Lapsed, pending and archived do not count; a `cancelled` membership with
    // paid time left does. Student wins only if every case is read correctly:
    // on a naive `status = 'active'` count UK would.
    const uk = await tier({ slug: "uk-member", name: "UK member", pricePennies: 5000 });
    const student = await tier({ slug: "student", name: "Student member", pricePennies: 3500 });

    await memberOn(student.id); // plain active
    await memberOn(student.id, { status: "cancelled", cancelAt: FUTURE }); // auto-renewal off, paid through — a member

    await memberOn(uk.id); // the only UK member who counts
    await memberOn(uk.id, { status: "lapsed" });
    await memberOn(uk.id, { status: "pending" });
    await memberOn(uk.id, { filingState: "archived" });
    await memberOn(uk.id, { status: "cancelled", cancelAt: PAST, periodEnd: PAST }); // paid through to a date gone by

    const tiers = await membership.listTierOptions(NOW);
    expect(tiers.find((t) => t.slug === "student")!.liveMembers).toBe(2);
    expect(tiers.find((t) => t.slug === "uk-member")!.liveMembers).toBe(1);
    expect(tiersLib.commonestJoinableTier(tiers)?.slug).toBe("student");
  });
});
