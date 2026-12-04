import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// THE ADMIN RECORD SPEAKS FOR ONE MEMBERSHIP ROW, AND IT HAS TO BE THE RIGHT ONE.
//
// A left join on `memberships` with `.limit(1)` and no ORDER BY is correct by
// accident for a member with a single row. For a rejoiner (lapsed in 2019, back
// in 2025) the tier, status, renewal date and free-year stage would be whichever
// row Postgres returned first, which is heap order, which is insertion order
// until something makes it not be. The WRITE path has the same shape: a staff
// tier change could land on the 2019 row and leave the live membership alone.
//
// `getMemberForAdmin` and `updateMember` both resolve through
// `currentMembershipId` (services/membership-check.ts): `liveMembership(now)`
// first, then the latest `started_at`. A tier moves only through
// `changeMembershipTier`, so the tier half of the write is that.
//
// 🛑 THE LAPSED ROW IS INSERTED FIRST, DELIBERATELY. Inserted second, it passes
// against an unordered `.limit(1)` too, and a test that passes against the bug
// is not a test. Heap order puts the older row in front, which is exactly the
// shape that shows a 2019 tier for a member who rejoined last year.
describe.skipIf(!hasDb)("the admin record reads the member's CURRENT membership (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let members: typeof import("../../src/services/members.js");
  let membership: typeof import("../../src/services/membership.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;

  const ACTOR_ID = "00000000-0000-4000-8000-0000000c0de1";
  const MEMBER_ID = "00000000-0000-4000-8000-0000000c0de2";
  const actor = { id: ACTOR_ID, role: "superadmin" } as unknown as Parameters<typeof members.getMemberForAdmin>[0];

  let oldTierId = "";
  let liveTierId = "";
  /** A third tier, so "the edit landed on the live row" and "the edit landed on
   *  the stale row" cannot both be satisfied by the same id. */
  let movedTierId = "";
  let oldMembershipId = "";
  let liveMembershipId = "";

  const YEAR = 365 * 24 * 60 * 60 * 1000;

  beforeAll(async () => {
    db = await getTestDb();
    members = await import("../../src/services/members.js");
    membership = await import("../../src/services/membership.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));

    await db.insert(schema.members).values([
      { id: ACTOR_ID, email: "actor@example.org", firstName: "A", lastName: "Ctor" },
      { id: MEMBER_ID, email: "rejoiner@example.org", firstName: "Rita", lastName: "Rejoiner" },
    ]);

    const tiers = await db
      .insert(schema.membershipTiers)
      .values([
        { slug: "student-member", name: "Student member", pricePennies: 3000, billingInterval: "year" },
        { slug: "uk-member", name: "UK member", pricePennies: 9000, billingInterval: "year" },
        { slug: "international-member", name: "International member", pricePennies: 7000, billingInterval: "year" },
      ])
      .returning({ id: schema.membershipTiers.id, slug: schema.membershipTiers.slug });
    oldTierId = tiers.find((t) => t.slug === "student-member")!.id;
    liveTierId = tiers.find((t) => t.slug === "uk-member")!.id;
    movedTierId = tiers.find((t) => t.slug === "international-member")!.id;

    const now = Date.now();
    // The 2019 membership, written first so it is the row an unordered query finds.
    const [stale] = await db
      .insert(schema.memberships)
      .values({
        memberId: MEMBER_ID,
        tierId: oldTierId,
        status: "lapsed",
        renewalType: "manual",
        startedAt: new Date(now - 6 * YEAR),
        currentPeriodEnd: new Date(now - 5 * YEAR),
      })
      .returning({ id: schema.memberships.id });
    oldMembershipId = stale!.id;

    // …and the one they hold today.
    const [live] = await db
      .insert(schema.memberships)
      .values({
        memberId: MEMBER_ID,
        tierId: liveTierId,
        status: "active",
        renewalType: "manual",
        startedAt: new Date(now - 30 * 24 * 60 * 60 * 1000),
        currentPeriodEnd: new Date(now + 300 * 24 * 60 * 60 * 1000),
      })
      .returning({ id: schema.memberships.id });
    liveMembershipId = live!.id;
  });

  afterAll(async () => {
    await resetDb();
  });

  it("shows the live membership's tier and status, not the lapsed one's", async () => {
    const rec = await members.getMemberForAdmin(actor, MEMBER_ID);
    expect(rec, "the member was not found").toBeTruthy();
    expect(rec!.tierSlug, "the record named the 2019 tier").toBe("uk-member");
    expect(rec!.storedStatus).toBe("active");
    expect(rec!.displayStatus).toBe("Active");
    // The renewal date has to come off the same row as the tier, or the record
    // is two memberships wearing one chip.
    expect(rec!.renewalDate!.slice(0, 4), "the renewal date came off a different row").toBe(
      new Date(Date.now() + 300 * 24 * 60 * 60 * 1000).toISOString().slice(0, 4),
    );
  });

  it("writes a staff tier and renewal-date change to the live membership, leaving the lapsed row alone", async () => {
    await membership.changeMembershipTier(actor, MEMBER_ID, { toSlug: "international-member" });
    await members.updateMember(actor, MEMBER_ID, { renewalDate: "2030-04-01" });

    const rows = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, MEMBER_ID));
    const live = rows.find((r) => r.id === liveMembershipId)!;
    const stale = rows.find((r) => r.id === oldMembershipId)!;

    expect(live.tierId, "the tier change did not reach the live membership").toBe(movedTierId);
    expect(live.currentPeriodEnd?.toISOString().slice(0, 10), "the renewal date did not reach the live membership").toBe("2030-04-01");

    expect(stale.tierId, "the tier change landed on the 2019 membership").toBe(oldTierId);
    expect(stale.currentPeriodEnd?.getUTCFullYear(), "the renewal date landed on the 2019 membership").toBe(
      new Date(Date.now() - 5 * YEAR).getUTCFullYear(),
    );
    expect(stale.status, "the edit changed the lapsed row's status").toBe("lapsed");
  });

  it("falls back to the latest started_at when no membership is live", async () => {
    // Both rows over: the record must still speak for the most recent one rather
    // than for whichever the planner hands back.
    await db.update(schema.memberships).set({ status: "lapsed" }).where(eq(schema.memberships.id, liveMembershipId));

    const rec = await members.getMemberForAdmin(actor, MEMBER_ID);
    expect(rec!.tierSlug, "with nothing live it fell back to the older row").toBe("international-member");
    expect(rec!.storedStatus).toBe("lapsed");
    expect(rec!.displayStatus).toBe("Former member");
  });
});
