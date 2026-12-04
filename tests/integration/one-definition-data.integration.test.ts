import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// ONE definition of "active", of "first joined" and of "years a member",
// used by every screen: the committee's UAT found People 709, Reports 712,
// "Member since" later than the join, and UKCP worded three ways.
describe.skipIf(!hasDb)("one definition of the member data (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let history: typeof import("../../src/services/membership-history.js");
  let reports: typeof import("../../src/services/reports.js");
  let overview: typeof import("../../src/services/committee-overview.js");
  let list: typeof import("../../src/services/members-list.js");
  let tierId: string;

  const now = new Date();
  const day = 24 * 3600 * 1000;
  const ago = (years: number) => new Date(now.getTime() - years * 365.25 * day);
  const ahead = new Date(now.getTime() + 200 * day);
  const staff = { id: "00000000-0000-0000-0000-0000000000c2", role: "superadmin" as const };

  const person = async (email: string, extra: Record<string, unknown> = {}) => {
    const [m] = await db.insert(schema.members).values({ email, firstName: email.split("@")[0]!, lastName: "Test", ...extra }).returning({ id: schema.members.id });
    return m!.id;
  };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    history = await import("../../src/services/membership-history.js");
    reports = await import("../../src/services/reports.js");
    overview = await import("../../src/services/committee-overview.js");
    list = await import("../../src/services/members-list.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [t] = await db.insert(schema.membershipTiers).values({ slug: "one-def", name: "Full", pricePennies: 12000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    tierId = t!.id;
  });

  describe("active members: card, table, Committee overview and People agree", () => {
    it("counts a person once, and never an archived or erased one", async () => {
      for (let i = 0; i < 6; i++) {
        const id = await person(`plain${i}@example.org`);
        await db.insert(schema.memberships).values({ memberId: id, tierId, status: "active", startedAt: ago(2), currentPeriodEnd: ahead });
      }
      // Two live rows: an old paid-through cancelled row and the current one.
      const two = await person("two@example.org");
      await db.insert(schema.memberships).values([
        { memberId: two, tierId, status: "cancelled", startedAt: ago(4), cancelAt: ahead, currentPeriodEnd: ahead },
        { memberId: two, tierId, status: "active", startedAt: ago(1), currentPeriodEnd: ahead },
      ]);
      // Archived and erased, each holding an `active` row.
      const arch = await person("arch@example.org", { filingState: "archived", archivedAt: now });
      await db.insert(schema.memberships).values({ memberId: arch, tierId, status: "active", startedAt: ago(3), currentPeriodEnd: ahead });
      const gone = await person("gone@example.org", { deletedAt: now });
      await db.insert(schema.memberships).values({ memberId: gone, tierId, status: "active", startedAt: ago(3), currentPeriodEnd: ahead });

      const card = await list.activeMemberCount(now);
      expect(card).toBe(7);

      const t = await reports.membershipBreakdown(now);
      expect(t.stats?.find((s) => s.label === "Active members")?.value).toBe(card);
      const activeRows = t.rows.filter((r) => r.cells[1] === "Active").reduce((a, r) => a + (r.cells[2] as number), 0);
      expect(activeRows, "the table's Active rows add up to the card").toBe(card);

      const o = await overview.committeeOverview(staff, now);
      const col = o.members.statuses.indexOf("Active");
      expect(o.members.all[col]).toBe(card);

      const people = await list.listMembers(staff);
      expect(people.filter((p) => p.status === "Active" && p.filingState !== "archived").length).toBe(card);
    });
  });

  describe("first joined and years", () => {
    it("a period earlier than the current membership: since is the period", async () => {
      const id = await person("early@example.org");
      await db.insert(schema.memberships).values({ memberId: id, tierId, status: "active", startedAt: ago(1), currentPeriodEnd: ahead });
      await db.insert(schema.membershipPeriods).values({ memberId: id, tierId, startedAt: ago(10), source: "wp-import" });
      expect((await history.firstJoinedByMember([id])).get(id)?.getTime()).toBe(ago(10).getTime());
      const row = (await list.listMembers(staff)).find((p) => p.id === id)!;
      expect(row.joined).toContain(String(ago(10).getFullYear()));
    });

    it("a rejoiner with a gap: since is the first year, years are actual tenure", async () => {
      const id = await person("rejoin@example.org");
      await db.insert(schema.memberships).values({ memberId: id, tierId, status: "active", startedAt: ago(2), currentPeriodEnd: ahead });
      await db.insert(schema.membershipPeriods).values([
        { memberId: id, tierId, startedAt: ago(12), endedAt: ago(8), source: "wp-import" }, // 4 years
        { memberId: id, tierId, startedAt: ago(2), source: "harbour" }, // 2 years, open
      ]);
      expect((await history.firstJoinedByMember([id])).get(id)?.getTime()).toBe(ago(12).getTime());
      expect((await history.memberYearsByMember(now, [id])).get(id)).toBe(6);
      const row = (await list.listMembers(staff)).find((p) => p.id === id)!;
      expect(row.memberYears).toBe(6);
      expect(row.joined).toContain(String(ago(12).getFullYear()));
    });

    it("a person with periods and no membership rows still has a first join", async () => {
      const id = await person("periodsonly@example.org");
      await db.insert(schema.membershipPeriods).values({ memberId: id, tierId, startedAt: ago(5), endedAt: ago(3), source: "wp-import" });
      expect((await history.firstJoinedByMember([id])).get(id)?.getTime()).toBe(ago(5).getTime());
      expect((await history.memberYearsByMember(now, [id])).get(id)).toBe(2);
    });

    it("a live membership with no start date has no first join, and the reconciler invents none", async () => {
      const id = await person("nostart@example.org");
      await db.insert(schema.memberships).values({ memberId: id, tierId, status: "active", startedAt: null, currentPeriodEnd: ahead });
      await history.reconcileMembershipPeriods(now);
      expect(await db.select().from(schema.membershipPeriods)).toHaveLength(0);
      expect((await history.firstJoinedByMember([id])).has(id)).toBe(false);
      const row = (await list.listMembers(staff)).find((p) => p.id === id)!;
      expect(row.joined).toBe("");
      // Still a member for the count: only the date is unknown.
      expect(await list.activeMemberCount(now)).toBe(1);
    });
  });

  describe("UKCP registration wording", () => {
    it("says Through the Society, Not through the Society (elsewhere only), or Not registered", async () => {
      const { ukcpRegistrationLabel } = await import("../../src/lib/member-options.js");
      expect(ukcpRegistrationLabel(true, [{ body: "UKCP" }])).toMatch(/^Through the /);
      expect(ukcpRegistrationLabel(false, [{ body: "UKCP", number: "12345" }])).toMatch(/^Not through the /);
      expect(ukcpRegistrationLabel(false, [{ body: "BACP" }])).toBe("Not registered");
      expect(ukcpRegistrationLabel(false, [])).toBe("Not registered");
    });
  });
});
