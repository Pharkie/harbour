import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// EVERY SCREEN AND EVERY WRITE MEANS THE SAME ROW BY "THEIR MEMBERSHIP".
//
// `currentMembershipFirst` (services/membership-check.ts) is the one order: the
// live row first, then the latest `started_at` (a self-serve pending join has
// none, so it comes last), then `created_at`. The record, Change tier, the
// account, People and the directory rule all take it, so none of them can
// describe a different membership of the same person.
//
// Two shapes tell a newest-row rule apart from it, and both happen:
//  - the NEWEST ROW IS NOT THE LIVE ONE: a merge moves a live membership onto a
//    record that already holds a later, ended one;
//  - a LAPSED MEMBER WITH AN UNFINISHED REJOIN: the join writes a new pending
//    row beside the old lapsed one, and it stays for up to seven days if they
//    leave Checkout.
describe.skipIf(!hasDb)("one rule for the member's current membership (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let members: typeof import("../../src/services/members.js");
  let membership: typeof import("../../src/services/membership.js");
  let account: typeof import("../../src/services/account.js");
  let eligibility: typeof import("../../src/services/directory-eligibility.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;

  const STAFF_ID = "00000000-0000-4000-8000-0000000c0e01";
  const MEMBER_ID = "00000000-0000-4000-8000-0000000c0e02";
  const staff = { id: STAFF_ID, role: "superadmin" } as unknown as Parameters<typeof members.getMemberForAdmin>[0];
  const self = { id: MEMBER_ID, role: "member" } as unknown as Parameters<typeof account.getAccountSummary>[0];

  const DAY = 24 * 60 * 60 * 1000;
  const YEAR = 365 * DAY;
  const tier: Record<"uk" | "student" | "international", string> = { uk: "", student: "", international: "" };

  beforeAll(async () => {
    db = await getTestDb();
    members = await import("../../src/services/members.js");
    membership = await import("../../src/services/membership.js");
    account = await import("../../src/services/account.js");
    eligibility = await import("../../src/services/directory-eligibility.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values([
      { id: STAFF_ID, email: "office@example.org", firstName: "Olive", lastName: "Office" },
      { id: MEMBER_ID, email: "marta.lindqvist@example.org", firstName: "Marta", lastName: "Lindqvist" },
    ]);
    const rows = await db
      .insert(schema.membershipTiers)
      .values([
        { slug: "uk-member", name: "UK member", pricePennies: 9000, billingInterval: "year" },
        // No listing on this tier, so `mayListInDirectory` tells the two rows apart.
        { slug: "student-member", name: "Student member", pricePennies: 3000, billingInterval: "year", directoryListingIncluded: false },
        { slug: "international-member", name: "International member", pricePennies: 7000, billingInterval: "year" },
      ])
      .returning({ id: schema.membershipTiers.id, slug: schema.membershipTiers.slug });
    tier.uk = rows.find((t) => t.slug === "uk-member")!.id;
    tier.student = rows.find((t) => t.slug === "student-member")!.id;
    tier.international = rows.find((t) => t.slug === "international-member")!.id;
  });

  const person = async () => (await members.queryPeople()).find((p) => p.id === MEMBER_ID)!;

  describe("the newest row is not the live one (two records merged)", () => {
    let liveId = "";
    let endedId = "";

    beforeEach(async () => {
      const now = Date.now();
      // The membership they hold today, made two days before the other row.
      const [live] = await db
        .insert(schema.memberships)
        .values({
          memberId: MEMBER_ID,
          tierId: tier.uk,
          status: "active",
          renewalType: "manual",
          startedAt: new Date(now - 30 * DAY),
          currentPeriodEnd: new Date(now + 300 * DAY),
          createdAt: new Date(now - 2 * DAY),
        })
        .returning({ id: schema.memberships.id });
      liveId = live!.id;
      // An ended membership with the later `created_at`: the row the old
      // newest-first rule picked.
      const [ended] = await db
        .insert(schema.memberships)
        .values({
          memberId: MEMBER_ID,
          tierId: tier.student,
          status: "lapsed",
          renewalType: "manual",
          startedAt: new Date(now - 6 * YEAR),
          currentPeriodEnd: new Date(now - 5 * YEAR),
          createdAt: new Date(now),
        })
        .returning({ id: schema.memberships.id });
      endedId = ended!.id;
    });

    it("the record, the account, People and the directory rule all read the live row", async () => {
      const rec = await members.getMemberForAdmin(staff, MEMBER_ID);
      expect(rec!.tierSlug).toBe("uk-member");
      expect(rec!.displayStatus).toBe("Active");

      const summary = await account.getAccountSummary(self);
      expect(summary!.membership!.tierName, "the account card read the ended row").toBe("UK member");
      expect(summary!.membership!.status).toBe("Active");

      const row = await person();
      expect(row.tier, "People read the ended row").toBe("uk-member");
      expect(row.status).toBe("Active");

      // The live tier includes a listing and the ended one does not.
      expect(await eligibility.mayListInDirectory(MEMBER_ID), "the listing rule read the ended row's tier").toBe(true);
    });

    it("Change tier moves the live membership the record shows, and leaves the ended row alone", async () => {
      const result = await membership.changeMembershipTier(staff, MEMBER_ID, { toSlug: "international-member" });
      expect(result.fromTier, "Change tier started from the ended row").toBe("UK member");

      const rows = await db.select().from(schema.memberships).where(eq(schema.memberships.memberId, MEMBER_ID));
      expect(rows.find((r) => r.id === liveId)!.tierId, "the tier change did not reach the live membership").toBe(tier.international);
      expect(rows.find((r) => r.id === endedId)!.tierId, "the tier change landed on the ended membership").toBe(tier.student);

      const changes = await db.select().from(schema.membershipTierChanges).where(eq(schema.membershipTierChanges.memberId, MEMBER_ID));
      expect(changes.map((c) => c.membershipId)).toEqual([liveId]);
    });
  });

  describe("a lapsed member who left a rejoin unfinished", () => {
    beforeEach(async () => {
      const now = Date.now();
      await db.insert(schema.memberships).values({
        memberId: MEMBER_ID,
        tierId: tier.uk,
        status: "lapsed",
        renewalType: "manual",
        startedAt: new Date(now - 6 * YEAR),
        currentPeriodEnd: new Date(now - YEAR),
        createdAt: new Date(now - 6 * YEAR),
      });
      // What `startJoin` writes for a signed-in rejoiner before Checkout.
      await db.insert(schema.memberships).values({ memberId: MEMBER_ID, tierId: tier.international, status: "pending", renewalType: "auto", createdAt: new Date(now - DAY) });
    });

    it("reads as a former member on the record, in People and on their own account", async () => {
      const rec = await members.getMemberForAdmin(staff, MEMBER_ID);
      expect(rec!.displayStatus).toBe("Former member");
      expect(rec!.tierSlug).toBe("uk-member");

      const row = await person();
      expect(row.status, "People ranked the unpaid join above the lapsed membership").toBe("Former member");
      expect(row.tier).toBe("uk-member");

      const summary = await account.getAccountSummary(self);
      expect(summary!.membership!.status, "the account read the unpaid join").toBe("Former member");
      expect(summary!.membership!.tierName).toBe("UK member");
    });
  });
});
