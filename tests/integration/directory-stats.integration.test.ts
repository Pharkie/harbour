import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Directory listing statistics end to end (docs/directory-stats.md).
//
// The half that matters most here is the ERASURE behaviour: the counts are kept,
// anonymised, as directory_enquiries and event attendance are. This drives a
// real erase and then reads the rows back, rather than asserting the FK looks
// right.

describe.skipIf(!hasDb)("directory listing statistics (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let stats: typeof import("../../src/services/directory-stats.js");
  let erase: typeof import("../../src/services/member-erase.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let isNull: typeof import("drizzle-orm").isNull;

  let memberId: string;
  let otherId: string;

  const CHROME =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
  // A REAL staff row, not a made-up uuid. `eraseMember` writes an audit entry
  // whose actor_id is a foreign key, so a phantom actor makes that write fail —
  // and the erase test would then pass while the audit half of it was broken.
  let staff: { id: string; role: "superadmin" };

  beforeAll(async () => {
    db = await getTestDb();
    stats = await import("../../src/services/directory-stats.js");
    erase = await import("../../src/services/member-erase.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq, isNull } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ name: "UK member", slug: "uk-member", pricePennies: 9000 })
      .returning({ id: schema.membershipTiers.id });
    const make = async (email: string, slug: string, website: string | null) => {
      const [m] = await db
        .insert(schema.members)
        .values({ email, firstName: "Listed", lastName: "Therapist", slug, directoryOptIn: true, postcode: "N5 1AA", website })
        .returning({ id: schema.members.id });
      await db.insert(schema.memberships).values({ memberId: m!.id, tierId: tier!.id, status: "active" });
      return m!.id;
    };
    memberId = await make("listed@example.org", "listed-therapist", "https://example.org");
    otherId = await make("other@example.org", "other-therapist", null);
    const [admin] = await db
      .insert(schema.members)
      .values({ email: "office@example.org", firstName: "Office", lastName: "Staff" })
      .returning({ id: schema.members.id });
    staff = { id: admin!.id, role: "superadmin" };
  });

  const usageRows = async () => db.select().from(schema.memberListingUsageDaily);

  it("counts views and a click, and rolls them up for the member", async () => {
    await stats.recordListingView(memberId, null, CHROME);
    await stats.recordListingView(memberId, null, CHROME);
    await stats.recordWebsiteClick(memberId, null, CHROME, "203.0.113.1");

    const own = await stats.getOwnListingStats({ id: memberId, role: "member" });
    expect(own).not.toBeNull();
    expect(own!.profileViews).toBe(2);
    expect(own!.websiteClicks).toBe(1);
  });

  it("🛑 one visitor address adds at most the daily cap of website clicks to a listing", async () => {
    for (let i = 0; i < stats.WEBSITE_CLICKS_PER_IP_DAILY + 10; i++) await stats.recordWebsiteClick(memberId, null, CHROME, "198.51.100.9");
    await stats.recordWebsiteClick(memberId, null, CHROME, "198.51.100.10");
    await stats.recordWebsiteClick(otherId, null, CHROME, "198.51.100.9");

    const own = await stats.getOwnListingStats({ id: memberId, role: "member" });
    expect(own!.websiteClicks, "capped for the looping address, counted for another").toBe(stats.WEBSITE_CLICKS_PER_IP_DAILY + 1);
    const other = (await usageRows()).find((r) => r.memberId === otherId);
    expect(other?.websiteClicks, "the cap is per listing").toBe(1);
  });

  it("🛑 a member's own views, staff and bots are not counted", async () => {
    await stats.recordListingView(memberId, { id: memberId, role: "member" }, CHROME);
    await stats.recordWebsiteClick(memberId, { id: memberId, role: "member" }, CHROME, "203.0.113.1");
    await stats.recordListingView(memberId, staff, CHROME);
    await stats.recordListingView(memberId, null, "Mozilla/5.0 (compatible; Googlebot/2.1)");
    expect(await usageRows()).toHaveLength(0);
  });

  describe("what an erasure does to the counts", () => {
    beforeEach(async () => {
      await stats.recordListingView(memberId, null, CHROME);
      await db.insert(schema.directoryEnquiries).values({ memberId, outcome: "sent" });
    });

    it("🛑 the erase inventory names both tables, with the reason on the line", async () => {
      // The inventory is what the office reads out to a member asking what will
      // survive. A table that is kept and not listed makes it a lie.
      const inv = await erase.eraseInventory(staff, memberId);
      expect(inv).not.toBeNull();
      const kept = inv!.kept.map((k) => k.label).join(" | ");
      expect(kept, "listing statistics must be declared as kept").toMatch(/listing statistics/i);
      expect(kept, "enquiries must be declared as kept").toMatch(/Find a therapist enquir(y|ies)/i);
      for (const line of inv!.kept.filter((k) => /listing statistics|Find a therapist enquir(y|ies)/i.test(k.label))) {
        expect(line.reason).toBe("Counted, not identified");
      }
      expect(inv!.partial).toBe(true);
    });

    it("🛑 keeps the counts as an anonymous number, and never names the erased member in the report", async () => {
      const before = await usageRows();
      expect(before.filter((r) => r.memberId === memberId)).toHaveLength(1);
      const totalViewsBefore = before.reduce((a, r) => a + r.profileViews, 0);

      // Erasure refuses a live membership, so it has ended first.
      await db.update(schema.memberships).set({ status: "lapsed" }).where(eq(schema.memberships.memberId, memberId));
      const res = await erase.eraseMember(staff, memberId, "Listed Therapist");
      expect(res).toEqual({ ok: true });

      // The person is gone.
      expect(await db.select().from(schema.members).where(eq(schema.members.id, memberId))).toHaveLength(0);

      // The counts are not.
      const after = await usageRows();
      expect(after, "the row survives the person").toHaveLength(before.length);
      expect(after.reduce((a, r) => a + r.profileViews, 0), "society-wide totals must not change retrospectively").toBe(totalViewsBefore);

      // And nothing on them says whose they were.
      const orphaned = await db.select().from(schema.memberListingUsageDaily).where(isNull(schema.memberListingUsageDaily.memberId));
      expect(orphaned, "member_id is set null, not cascaded").toHaveLength(1);
      expect(orphaned[0]!.profileViews).toBe(1);

      // Same for the enquiry log.
      const enq = await db.select().from(schema.directoryEnquiries);
      expect(enq).toHaveLength(1);
      expect(enq[0]!.memberId).toBeNull();

      // The report counts them and never names them.
      const rows = await stats.listingUsage({ from: "2000-01-01", to: "2100-01-01" });
      expect(rows.map((r) => r.memberId), "the erased member has no row of their own").not.toContain(memberId);
      expect(rows.map((r) => r.memberId)).toContain(otherId);
    });
  });
});
