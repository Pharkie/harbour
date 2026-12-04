import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * A billed member with NO period end owns no date, so there is no cycle to be
 * due for. `renewalCycleEnd` must not fall back to the anniversary of
 * `started_at`, which would make a member the office added seconds earlier
 * "due" on their first sign-in.
 */
const hasDb = await testDbAvailable();
const DAY = 86_400_000;

describe.skipIf(!hasDb)("renewalCycleEnd — a billed member with no period end", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let wizard: typeof import("../../src/services/member-wizard.js");

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    wizard = await import("../../src/services/member-wizard.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  it("answers null rather than a guessed anniversary", async () => {
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk", name: "UK member", pricePennies: 5000, billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    const [m] = await db
      .insert(schema.members)
      .values({ firstName: "No", lastName: "PeriodEnd", email: "no-period-end@example.org" })
      .returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId: tier!.id,
      status: "active",
      renewalType: "manual",
      startedAt: new Date(Date.now() - 400 * DAY),
      currentPeriodEnd: null,
    });
    expect(await wizard.renewalCycleEnd(m!.id, new Date())).toBeNull();
  });

  it("still dates a life member off their anniversary", async () => {
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "life", name: "Life member", pricePennies: 0, billingInterval: null })
      .returning({ id: schema.membershipTiers.id });
    const [m] = await db
      .insert(schema.members)
      .values({ firstName: "Life", lastName: "Member", email: "life-cycle@example.org" })
      .returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active", renewalType: "manual", startedAt: new Date(Date.now() - 400 * DAY), currentPeriodEnd: null });
    expect(await wizard.renewalCycleEnd(m!.id, new Date())).not.toBeNull();
  });
});
