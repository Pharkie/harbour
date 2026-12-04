import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { stubGeocoders } from "./geocode-stub.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// mergeMembers carries what the merged record says about the person: a
// recorded marketing refusal, the membership years held under it, and the
// membership itself. Needs a real Postgres.

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("mergeMembers: refusal and membership history (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let mergeMembers: typeof import("../../src/services/member-merge.js")["mergeMembers"];
  let membershipOverTime: typeof import("../../src/services/membership-history.js")["membershipOverTime"];
  let firstJoinedByMember: typeof import("../../src/services/membership-history.js")["firstJoinedByMember"];
  let findDuplicateGroups: typeof import("../../src/services/member-merge.js")["findDuplicateGroups"];
  let schema: typeof import("../../src/db/schema/index.js");
  const admin = { id: "00000000-0000-0000-0000-000000000001", role: "superadmin" as const };

  let restoreFetch: (() => void) | null = null;

  beforeAll(async () => {
    restoreFetch = stubGeocoders();
    db = await getTestDb();
    ({ mergeMembers, findDuplicateGroups } = await import("../../src/services/member-merge.js"));
    ({ membershipOverTime, firstJoinedByMember } = await import("../../src/services/membership-history.js"));
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => {
    restoreFetch?.();
    await resetDb();
  });
  beforeEach(async () => resetDb());

  type Consent = { marketingOptIn: boolean; marketingOptInAt?: Date | null; unsubscribedAt?: Date | null };
  const person = async (email: string, first: string, last: string, consent: Consent): Promise<string> => {
    const [row] = await db.insert(schema.members).values({ email, firstName: first, lastName: last, ...consent }).returning({ id: schema.members.id });
    return row!.id;
  };
  const consentOf = async (id: string) => {
    const [row] = await db
      .select({ optIn: schema.members.marketingOptIn, at: schema.members.marketingOptInAt, unsubscribedAt: schema.members.unsubscribedAt })
      .from(schema.members)
      .where(eq(schema.members.id, id));
    return row!;
  };

  describe("a marketing refusal", () => {
    it("carries a refusal recorded on the merged record when the survivor's consent has no date", async () => {
      const survivor = await person("rosa.lind@example.org", "Rosa", "Lind", { marketingOptIn: true });
      const refusedAt = new Date("2026-05-12T09:30:00Z");
      const merged = await person("r.lind@example.org", "Rosa", "Lind", { marketingOptIn: false, unsubscribedAt: refusedAt });

      await mergeMembers(admin, survivor, merged);

      expect(await consentOf(survivor)).toEqual({ optIn: false, at: null, unsubscribedAt: refusedAt });
    });

    it("carries a refusal made after the survivor's consent", async () => {
      const consentedAt = new Date("2026-02-01T10:00:00Z");
      const refusedAt = new Date("2026-06-20T14:00:00Z");
      const survivor = await person("tomas.berg@example.org", "Tomas", "Berg", { marketingOptIn: true, marketingOptInAt: consentedAt });
      const merged = await person("tomas.b@example.org", "Tomas", "Berg", { marketingOptIn: false, unsubscribedAt: refusedAt });

      await mergeMembers(admin, survivor, merged);

      // The consent stays on record: it happened, and the refusal came after it.
      expect(await consentOf(survivor)).toEqual({ optIn: false, at: consentedAt, unsubscribedAt: refusedAt });
    });

    it("keeps the survivor's consent when it was given after the refusal", async () => {
      const refusedAt = new Date("2026-02-01T10:00:00Z");
      const consentedAt = new Date("2026-06-20T14:00:00Z");
      const survivor = await person("ines.holt@example.org", "Ines", "Holt", { marketingOptIn: true, marketingOptInAt: consentedAt });
      const merged = await person("ines.h@example.org", "Ines", "Holt", { marketingOptIn: false, unsubscribedAt: refusedAt });

      await mergeMembers(admin, survivor, merged);

      expect(await consentOf(survivor)).toEqual({ optIn: true, at: consentedAt, unsubscribedAt: null });
    });

    it("ignores a bare false, which a booking contact has without being asked", async () => {
      const survivor = await person("owen.marsh@example.org", "Owen", "Marsh", { marketingOptIn: true });
      const merged = await person("owen.m@example.org", "Owen", "Marsh", { marketingOptIn: false });

      await mergeMembers(admin, survivor, merged);

      expect(await consentOf(survivor)).toEqual({ optIn: true, at: null, unsubscribedAt: null });
    });
  });

  describe("membership history", () => {
    it("moves the merged record's periods to the survivor, closing its open one, so the headcount counts the person once", async () => {
      const survivor = await person("hanna.vale@example.org", "Hanna", "Vale", { marketingOptIn: true });
      const merged = await person("h.vale@example.org", "Hanna", "Vale", { marketingOptIn: true });
      const p = schema.membershipPeriods;
      const now = new Date();
      const monthsAgo = (n: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - n, 1));

      // Both records were members throughout the last year, and the merged
      // one held an earlier run as well.
      await db.update(schema.appSettings).set({ membershipHistoryFrom: new Date("2015-01-01T00:00:00Z") });
      await db.insert(p).values([
        { memberId: survivor, startedAt: monthsAgo(18), source: "harbour" },
        { memberId: merged, startedAt: new Date("2016-10-01T00:00:00Z"), endedAt: new Date("2019-10-01T00:00:00Z"), endedReason: "not renewed", source: "harbour" },
        { memberId: merged, startedAt: monthsAgo(15), source: "harbour" },
      ]);

      await mergeMembers(admin, survivor, merged);

      const left = await db.select({ id: p.id }).from(p).where(eq(p.memberId, merged));
      expect(left).toHaveLength(0);
      const held = await db
        .select({ startedAt: p.startedAt, endedAt: p.endedAt, endedReason: p.endedReason })
        .from(p)
        .where(eq(p.memberId, survivor))
        .orderBy(p.startedAt);
      expect(held).toHaveLength(3);
      expect(held.filter((r) => r.endedAt === null)).toHaveLength(1);
      expect(held[0]).toMatchObject({ endedReason: "not renewed" });
      expect(held[1]!.startedAt).toEqual(monthsAgo(18));
      expect(held[1]!.endedAt).toBeNull();
      expect(held[2]!.startedAt).toEqual(monthsAgo(15));
      expect(held[2]!.endedAt).not.toBeNull();
      expect(held[2]!.endedReason).toBe("records merged");

      const series = await membershipOverTime("12m", new Date());
      expect(series.points.length).toBeGreaterThan(0);
      for (const point of series.points) expect(point.count).toBe(1);
    });

    it("moves an open period when the survivor holds none", async () => {
      const survivor = await person("ada.quill@example.org", "Ada", "Quill", { marketingOptIn: true });
      const merged = await person("ada.q@example.org", "Ada", "Quill", { marketingOptIn: true });
      const p = schema.membershipPeriods;
      await db.insert(p).values({ memberId: merged, startedAt: new Date("2024-04-01T00:00:00Z"), source: "harbour" });

      await mergeMembers(admin, survivor, merged);

      const held = await db.select({ endedAt: p.endedAt, endedReason: p.endedReason }).from(p).where(eq(p.memberId, survivor));
      expect(held).toHaveLength(1);
      expect(held[0]!.endedAt).not.toBeNull();
      expect(held[0]!.endedReason).toBe("records merged");
    });
  });
  describe("the membership", () => {
    const year = 365 * 86_400_000;
    const tier = async (): Promise<string> => {
      const [row] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 9000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
      return row!.id;
    };
    const paying = (memberId: string, tierId: string) => ({
      memberId,
      tierId,
      status: "active" as const,
      renewalType: "auto" as const,
      stripeSubscriptionId: "sub_merge_paying",
      startedAt: new Date(Date.now() - year / 2),
      currentPeriodEnd: new Date(Date.now() + year / 2),
    });
    const held = async (memberId: string) =>
      db.select({ id: schema.memberships.id, status: schema.memberships.status, sub: schema.memberships.stripeSubscriptionId }).from(schema.memberships).where(eq(schema.memberships.memberId, memberId));
    const record = async (id: string) => {
      const [row] = await db.select({ filingState: schema.members.filingState, customer: schema.members.stripeCustomerId }).from(schema.members).where(eq(schema.members.id, id));
      return row!;
    };

    it("moves a paying membership, its subscription and its Stripe customer to a booking contact kept in its place", async () => {
      const tierId = await tier();
      const contact = await person("jane.smith@example.org", "Jane", "Smith", { marketingOptIn: false });
      await db.update(schema.members).set({ filingState: "contact" }).where(eq(schema.members.id, contact));
      const member = await person("jane.smith@work.example.org", "Jane", "Smith", { marketingOptIn: true });
      await db.update(schema.members).set({ stripeCustomerId: "cus_merge_jane" }).where(eq(schema.members.id, member));
      const [ms] = await db.insert(schema.memberships).values(paying(member, tierId)).returning({ id: schema.memberships.id });
      const p = schema.membershipPeriods;
      await db.insert(p).values({ memberId: member, startedAt: new Date(Date.now() - year / 2), source: "harbour" });

      const groups = await findDuplicateGroups(admin);
      const labels = Object.fromEntries(groups[0]!.members.map((m) => [m.email, m.membership]));
      expect(labels).toEqual({ "jane.smith@example.org": "No membership", "jane.smith@work.example.org": "UK member · auto-renewing" });

      await mergeMembers(admin, contact, member);

      expect(await held(contact)).toEqual([{ id: ms!.id, status: "active", sub: "sub_merge_paying" }]);
      expect(await record(contact)).toEqual({ filingState: "member", customer: "cus_merge_jane" });
      const periods = await db.select({ endedAt: p.endedAt }).from(p).where(eq(p.memberId, contact));
      expect(periods).toEqual([{ endedAt: null }]);
    });

    it("keeps the survivor's current membership and drops the merged record's lapsed one", async () => {
      const tierId = await tier();
      const survivor = await person("lena.ward@example.org", "Lena", "Ward", { marketingOptIn: true });
      const merged = await person("l.ward@example.org", "Lena", "Ward", { marketingOptIn: true });
      const [current] = await db.insert(schema.memberships).values(paying(survivor, tierId)).returning({ id: schema.memberships.id });
      await db.insert(schema.memberships).values({ memberId: merged, tierId, status: "lapsed", renewalType: "manual", startedAt: new Date("2019-01-01T00:00:00Z"), currentPeriodEnd: new Date("2020-01-01T00:00:00Z") });

      await mergeMembers(admin, survivor, merged);

      expect(await held(survivor)).toEqual([{ id: current!.id, status: "active", sub: "sub_merge_paying" }]);
      expect(await held(merged)).toEqual([]);
    });

    const periodsOf = async (id: string) =>
      (await db.select({ at: schema.membershipPeriods.startedAt, end: schema.membershipPeriods.endedAt }).from(schema.membershipPeriods).where(eq(schema.membershipPeriods.memberId, id)))
        .map((r) => [r.at.toISOString().slice(0, 10), r.end?.toISOString().slice(0, 10) ?? null])
        .sort();
    const lapsed = (memberId: string, tierId: string, from: string, to: string, status: "lapsed" | "cancelled" | "pending" = "lapsed") => ({ memberId, tierId, status, renewalType: "manual" as const, startedAt: new Date(from), currentPeriodEnd: new Date(to) });

    it("keeps the earlier first-joined date and the merged record's history when the survivor's current membership stands", async () => {
      const tierId = await tier();
      const survivor = await person("martin.milton@example.org", "Martin", "Milton", { marketingOptIn: true });
      const merged = await person("m.milton@example.org", "Martin", "Milton", { marketingOptIn: true });
      await db.insert(schema.memberships).values(paying(survivor, tierId));
      // A lapsed 2022 row with no period of its own, and a period from 2023.
      await db.insert(schema.memberships).values(lapsed(merged, tierId, "2022-03-01T00:00:00Z", "2023-03-01T00:00:00Z"));
      await db.insert(schema.membershipPeriods).values({ memberId: merged, tierId, startedAt: new Date("2023-06-01T00:00:00Z"), endedAt: new Date("2024-06-01T00:00:00Z"), source: "harbour" });

      await mergeMembers(admin, survivor, merged);

      expect((await firstJoinedByMember([survivor])).get(survivor)?.toISOString()).toBe("2022-03-01T00:00:00.000Z");
      expect(await periodsOf(survivor)).toEqual([["2022-03-01", "2023-03-01"], ["2023-06-01", "2024-06-01"]]);
    });

    it("writes no period for a pending row, which never became a membership", async () => {
      const tierId = await tier();
      const survivor = await person("quinn.ash@example.org", "Quinn", "Ash", { marketingOptIn: true });
      const merged = await person("q.ash@example.org", "Quinn", "Ash", { marketingOptIn: true });
      await db.insert(schema.memberships).values(paying(survivor, tierId));
      await db.insert(schema.memberships).values(lapsed(merged, tierId, "2021-01-01T00:00:00Z", "2022-01-01T00:00:00Z", "pending"));

      await mergeMembers(admin, survivor, merged);

      expect(await periodsOf(survivor)).toEqual([]);
    });

    it("does not duplicate a period that already covers the lapsed row", async () => {
      const tierId = await tier();
      const survivor = await person("rae.cole@example.org", "Rae", "Cole", { marketingOptIn: true });
      const merged = await person("r.cole@example.org", "Rae", "Cole", { marketingOptIn: true });
      await db.insert(schema.memberships).values(paying(survivor, tierId));
      await db.insert(schema.memberships).values(lapsed(merged, tierId, "2020-01-01T00:00:00Z", "2021-01-01T00:00:00Z"));
      await db.insert(schema.membershipPeriods).values({ memberId: merged, tierId, startedAt: new Date("2019-12-15T00:00:00Z"), endedAt: new Date("2021-01-10T00:00:00Z"), source: "wp-import" });

      await mergeMembers(admin, survivor, merged);

      expect(await periodsOf(survivor)).toEqual([["2019-12-15", "2021-01-10"]]);
    });

    it("writes the head of a lapsed row that began before the periods overlapping it", async () => {
      const tierId = await tier();
      const survivor = await person("tess.oak@example.org", "Tess", "Oak", { marketingOptIn: true });
      const merged = await person("t.oak@example.org", "Tess", "Oak", { marketingOptIn: true });
      await db.insert(schema.memberships).values(paying(survivor, tierId));
      await db.insert(schema.memberships).values(lapsed(merged, tierId, "2020-01-01T00:00:00Z", "2021-01-01T00:00:00Z"));
      await db.insert(schema.membershipPeriods).values({ memberId: merged, tierId, startedAt: new Date("2020-06-01T00:00:00Z"), endedAt: new Date("2020-12-01T00:00:00Z"), source: "wp-import" });

      await mergeMembers(admin, survivor, merged);

      expect(await periodsOf(survivor)).toEqual([["2020-01-01", "2020-06-01"], ["2020-06-01", "2020-12-01"]]);
      expect((await firstJoinedByMember([survivor])).get(survivor)?.toISOString()).toBe("2020-01-01T00:00:00.000Z");
    });

    it("keeps both records' history when the survivor holds a lapsed row too", async () => {
      const tierId = await tier();
      const survivor = await person("sol.reed@example.org", "Sol", "Reed", { marketingOptIn: true });
      const merged = await person("s.reed@example.org", "Sol", "Reed", { marketingOptIn: true });
      await db.insert(schema.memberships).values(lapsed(survivor, tierId, "2024-01-01T00:00:00Z", "2025-01-01T00:00:00Z"));
      await db.insert(schema.membershipPeriods).values({ memberId: survivor, tierId, startedAt: new Date("2024-01-01T00:00:00Z"), endedAt: new Date("2025-01-01T00:00:00Z"), source: "harbour" });
      await db.insert(schema.memberships).values(lapsed(merged, tierId, "2018-05-01T00:00:00Z", "2019-05-01T00:00:00Z", "cancelled"));

      await mergeMembers(admin, survivor, merged);

      // Neither is current, so the merged row moves whole, and its first-joined stands.
      expect((await firstJoinedByMember([survivor])).get(survivor)?.toISOString()).toBe("2018-05-01T00:00:00.000Z");
      expect(await held(survivor)).toHaveLength(2);
    });

    it("fills the private contact fields the survivor leaves empty, the home address whole, and leaves what goes live alone", async () => {
      const survivor = await person("pia.nash@example.org", "Pia", "Nash", { marketingOptIn: true });
      const merged = await person("p.nash@example.org", "Pia", "Nash", { marketingOptIn: true });
      await db.update(schema.members).set({ phone: "phone-kept" }).where(eq(schema.members.id, survivor));
      await db
        .update(schema.members)
        .set({ phone: "phone-other", workEmail: "pia@work.example.org", address: "1 Plaka", addressLine2: "Flat 2", town: "Athens", country: "Greece", bio: "Counsellor", website: "https://pia.example.org" })
        .where(eq(schema.members.id, merged));

      await mergeMembers(admin, survivor, merged);

      const [row] = await db.select().from(schema.members).where(eq(schema.members.id, survivor));
      expect(row).toMatchObject({ phone: "phone-kept", workEmail: "pia@work.example.org", address: "1 Plaka", addressLine2: "Flat 2", town: "Athens", country: "Greece", bio: null, website: null, email: "pia.nash@example.org" });
      expect(row!.latitude).not.toBeNull();
      const [audit] = await db.select({ detail: schema.auditLog.detail }).from(schema.auditLog).where(eq(schema.auditLog.action, "member.merged"));
      expect(audit!.detail).toMatchObject({ copiedColumns: ["work_email", "home address"] });
    });

    it("copies no part of the home address when the survivor already has some of it", async () => {
      const survivor = await person("uma.dane@example.org", "Uma", "Dane", { marketingOptIn: true });
      const merged = await person("u.dane@example.org", "Uma", "Dane", { marketingOptIn: true });
      await db.update(schema.members).set({ town: "Leeds" }).where(eq(schema.members.id, survivor));
      await db.update(schema.members).set({ address: "9 Plaka", town: "Athens", postcode: "postcode-other", country: "Greece" }).where(eq(schema.members.id, merged));

      await mergeMembers(admin, survivor, merged);

      const [row] = await db.select({ address: schema.members.address, town: schema.members.town, postcode: schema.members.postcode, country: schema.members.country }).from(schema.members).where(eq(schema.members.id, survivor));
      expect(row).toEqual({ address: null, town: "Leeds", postcode: null, country: null });
    });

    it("suggests the record holding the current membership, never an archived one, and nothing on a tie", async () => {
      const tierId = await tier();
      const stale = await person("vic.moss@example.org", "Vic", "Moss", { marketingOptIn: true });
      const paying1 = await person("v.moss@example.org", "Vic", "Moss", { marketingOptIn: true });
      await db.insert(schema.memberships).values(lapsed(stale, tierId, "2022-01-01T00:00:00Z", "2023-01-01T00:00:00Z"));
      await db.insert(schema.memberships).values(paying(paying1, tierId));
      // Written last, so the stale record is the one `updated_at` would pick.
      await db.update(schema.members).set({ updatedAt: new Date() }).where(eq(schema.members.id, stale));
      expect((await findDuplicateGroups(admin))[0]!.suggestedKeepId).toBe(paying1);

      await db.update(schema.members).set({ filingState: "archived", archivedAt: new Date() }).where(eq(schema.members.id, paying1));
      expect((await findDuplicateGroups(admin))[0]!.suggestedKeepId).toBe(stale);

      await db.update(schema.members).set({ filingState: "member" }).where(eq(schema.members.id, paying1));
      await db.delete(schema.memberships).where(eq(schema.memberships.memberId, paying1));
      await db.insert(schema.memberships).values(lapsed(paying1, tierId, "2022-01-01T00:00:00Z", "2023-01-01T00:00:00Z"));
      expect((await findDuplicateGroups(admin))[0]!.suggestedKeepId).toBeNull();
    });

    it("refuses two current memberships, and a current one going to an archived record", async () => {
      const tierId = await tier();
      const a = await person("omar.reed@example.org", "Omar", "Reed", { marketingOptIn: true });
      const b = await person("o.reed@example.org", "Omar", "Reed", { marketingOptIn: true });
      await db.insert(schema.memberships).values(paying(b, tierId));
      await db.insert(schema.memberships).values({ ...paying(a, tierId), stripeSubscriptionId: null, renewalType: "manual" });

      await expect(mergeMembers(admin, a, b)).rejects.toThrow("Both records hold a current membership");

      await db.delete(schema.memberships).where(eq(schema.memberships.memberId, a));
      await db.update(schema.members).set({ filingState: "archived", archivedAt: new Date() }).where(eq(schema.members.id, a));
      await expect(mergeMembers(admin, a, b)).rejects.toThrow("Omar Reed is archived");
      expect(await held(b)).toHaveLength(1);
    });
  });
});
