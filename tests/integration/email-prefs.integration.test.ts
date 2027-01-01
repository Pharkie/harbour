import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Granular email preferences: a category opt-out row excludes a member from a
// campaign of that category, while leaving them on other categories AND leaving
// the master marketing switch untouched. Absence of a row = subscribed.
describe.skipIf(!hasDb)("email preferences (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let prefs: typeof import("../../src/services/email-prefs.js");
  let campaigns: typeof import("../../src/services/campaigns.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let audiences: typeof import("../../src/services/campaigns-audience.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000e1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    prefs = await import("../../src/services/email-prefs.js");
    campaigns = await import("../../src/services/campaigns.js");
    schema = await import("../../src/db/schema/index.js");
    audiences = await import("../../src/services/campaigns-audience.js");
  });

  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  async function seed() {
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.com", firstName: "Ad", lastName: "Min" });
    const rows = await db
      .insert(schema.members)
      .values([
        { email: "a@example.com", firstName: "A", lastName: "One", accreditation: "UKCP", marketingOptIn: true },
        { email: "b@example.com", firstName: "B", lastName: "Two", accreditation: "UKCP", marketingOptIn: true },
      ])
      .returning({ id: schema.members.id, email: schema.members.email });
    return { a: rows.find((r) => r.email === "a@example.com")!, b: rows.find((r) => r.email === "b@example.com")! };
  }

  it("shows an unproven tick as not a yes, to the person, staff and the preferences page", async () => {
    const { a } = await seed();
    await db.update(schema.members).set({ marketingOptInSource: "join:unproven" }).where(eq(schema.members.id, a.id));
    expect((await prefs.getOwnMarketing({ id: a.id, role: "member" }))?.optIn).toBe(false);
    expect((await prefs.getMemberMarketing(admin, a.id))?.optIn).toBe(false);
    expect((await prefs.getMarketingByMember(a.id))?.optIn).toBe(false);
  });

  it("takes their own tick over an unproven one, dated or not, as the yes", async () => {
    const { a } = await seed();
    await db.update(schema.members).set({ marketingOptInSource: "join:unproven", marketingOptInAt: new Date("2026-01-01T00:00:00Z") }).where(eq(schema.members.id, a.id));
    expect((await prefs.setOwnMarketing({ id: a.id, role: "member" }, true, {}))?.optIn).toBe(true);
  });

  const all = { newsletter: true, announcements: true, journal: true, "event-reminders": true, noticeboard: true };
  it.each([
    ["the account page", (id: string) => prefs.setOwnMarketing({ id, role: "member" }, false, all)],
    ["the emailed preferences page", (id: string) => prefs.setMarketingByMember(id, false, all)],
    ["the welcome step", (id: string) => prefs.setOnboardingMarketing({ id, role: "member" }, false, {})],
  ])("records no refusal when %s is saved with its empty box left empty while a join's tick awaits proof", async (_name, save) => {
    const { a } = await seed();
    await db.update(schema.members).set({ marketingOptIn: false, marketingOptInSource: null }).where(eq(schema.members.id, a.id));
    const tickedAt = new Date();
    await save(a.id);
    const [m] = await db.select().from(schema.members).where(eq(schema.members.id, a.id));
    expect(m!.unsubscribedAt).toBeNull();
    await prefs.setJoinMarketing(a.id, true, new Date(), tickedAt);
    expect((await prefs.getOwnMarketing({ id: a.id, role: "member" }))?.optIn).toBe(true);
  });

  it("defaults to subscribed on every category (no rows)", async () => {
    const { a } = await seed();
    const p = (await prefs.getMemberMarketing(admin, a.id))?.categories;
    expect(p).toEqual({ newsletter: true, announcements: true, journal: true, "ad-hoc": true, "event-reminders": true, noticeboard: true });
  });

  it("opting out of one category is stored, scoped, and reversible; master untouched", async () => {
    const { a } = await seed();
    await prefs.setMemberEmailPref(admin, a.id, "newsletter", false);
    expect((await prefs.getMemberMarketing(admin, a.id))?.categories).toEqual({ newsletter: false, announcements: true, journal: true, "ad-hoc": true, "event-reminders": true, noticeboard: false });

    // Master marketing switch is not touched by a category opt-out.
    const [m] = await db.select({ opt: schema.members.marketingOptIn }).from(schema.members).where(eq(schema.members.id, a.id));
    expect(m!.opt).toBe(true);

    // Turning it back on removes the row.
    await prefs.setMemberEmailPref(admin, a.id, "newsletter", true);
    expect((await prefs.getMemberMarketing(admin, a.id))?.categories).toEqual({ newsletter: true, announcements: true, journal: true, "ad-hoc": true, "event-reminders": true, noticeboard: true });
  });

  it("excludes a category opt-out from a campaign of that category only", async () => {
    const { a, b } = await seed();
    // A opts out of newsletters (but stays on announcements).
    await prefs.setMemberEmailPref(admin, a.id, "newsletter", false);

    // A newsletter draft to the two counts only the still-subscribed member.
    const to = { audienceKey: "members", audienceMemberIds: [a.id, b.id] };
    const nl = await campaigns.saveDraft(admin, { subject: "News", blocks: [{ type: "text", text: "x" }], ...to, category: "newsletter" });
    expect((await campaigns.getCampaignForEdit(admin, nl.id))!.recipientCount).toBe(1);

    // An announcements draft to the same two still reaches both.
    const ann = await campaigns.saveDraft(admin, { subject: "Notice", blocks: [{ type: "text", text: "x" }], ...to, category: "announcements" });
    expect((await campaigns.getCampaignForEdit(admin, ann.id))!.recipientCount).toBe(2);
  });

  it("token-context getter/setter (the no-sign-in preferences page) round-trips", async () => {
    const { a } = await seed();
    // Turn the master off + only announcements on.
    const ok = await prefs.setMarketingByMember(a.id, false, { newsletter: false, announcements: true, "event-reminders": false });
    expect(ok).toBe(true);
    const got = await prefs.getMarketingByMember(a.id);
    expect(got).toMatchObject({ optIn: false, firstName: "A", categories: { newsletter: false, announcements: true, "event-reminders": false } });

    // Re-opt-in clears the unsubscribe stamp.
    await prefs.setMarketingByMember(a.id, true, { newsletter: true, announcements: true, journal: true, "ad-hoc": true, "event-reminders": true, noticeboard: true });
    const [m] = await db.select({ opt: schema.members.marketingOptIn, when: schema.members.unsubscribedAt }).from(schema.members).where(eq(schema.members.id, a.id));
    expect(m!.opt).toBe(true);
    expect(m!.when).toBeNull();
  });

  it("token opt-out helper flips one category off without auth", async () => {
    const { b } = await seed();
    const r = await prefs.optOutCategory(b.id, "event-reminders");
    expect(r.ok).toBe(true);
    expect(r.name).toBe("B");
    expect((await prefs.getMemberMarketing(admin, b.id))?.categories).toEqual({ newsletter: true, announcements: true, journal: true, "ad-hoc": true, "event-reminders": false, noticeboard: true });
  });
  describe("Noticeboard follows Newsletter until the member chooses", () => {
    const state = async (id: string) => (await prefs.getMemberMarketing(admin, id))!.categories;
    const audience = async (a: { id: string }, b: { id: string }, category: "noticeboard") => {
      const d = await campaigns.saveDraft(admin, { subject: "Post", blocks: [{ type: "text", text: "x" }], audienceKey: "members", audienceMemberIds: [a.id, b.id], category });
      return (await campaigns.getCampaignForEdit(admin, d.id))!.recipientCount;
    };

    const audienceIds = async (a: { id: string }, b: { id: string }) => (await audiences.audienceForMembers([a.id, b.id], true, "noticeboard")).map((r) => r.id);
    const rowsOf = async (id: string) =>
      (await db.select({ category: schema.memberEmailPrefs.category, at: schema.memberEmailPrefs.createdAt }).from(schema.memberEmailPrefs).where(eq(schema.memberEmailPrefs.memberId, id))).sort((x, y) => x.category.localeCompare(y.category));
    const all = { newsletter: true, announcements: true, journal: true, "event-reminders": true, noticeboard: true };

    it("follows Newsletter both ways when nothing is chosen", async () => {
      const { a, b } = await seed();
      await prefs.setMemberEmailPref(admin, a.id, "newsletter", false);
      expect((await state(a.id)).noticeboard).toBe(false);
      expect((await state(b.id)).noticeboard).toBe(true);
      expect(await audience(a, b, "noticeboard")).toBe(1);
    });

    it("an explicit choice wins in both directions", async () => {
      const { a, b } = await seed();
      await prefs.setMemberEmailPref(admin, a.id, "newsletter", false);
      await prefs.setMemberEmailPref(admin, a.id, "noticeboard", true); // wanted while Newsletter is off
      await prefs.setMemberEmailPref(admin, b.id, "noticeboard", false); // refused while Newsletter is on
      expect((await state(a.id)).noticeboard).toBe(true);
      expect((await state(b.id)).noticeboard).toBe(false);
      expect(await audience(a, b, "noticeboard")).toBe(1);
      expect((await audienceIds(a, b)).sort()).toEqual([a.id]);
    });

    it("the master switch off means not subscribed, whatever was chosen", async () => {
      const { a, b } = await seed();
      await prefs.setMemberEmailPref(admin, a.id, "noticeboard", true);
      await prefs.setMemberMarketingMaster(admin, a.id, false);
      await prefs.setMemberMarketingMaster(admin, b.id, false);
      expect(await audience(a, b, "noticeboard")).toBe(0);
    });

    it("an unsubscribe from a Noticeboard email changes Noticeboard only", async () => {
      const { a } = await seed();
      await prefs.optOutCategory(a.id, "noticeboard");
      expect(await state(a.id)).toEqual({ newsletter: true, announcements: true, journal: true, "ad-hoc": true, "event-reminders": true, noticeboard: false });
    });

    it("A: unticking Newsletter alone, Noticeboard left as drawn, records no Noticeboard choice", async () => {
      const { a } = await seed();
      await prefs.setMarketingByMember(a.id, true, { ...all, newsletter: false }); // no script: compared with what was drawn
      expect((await rowsOf(a.id)).map((r) => r.category)).toEqual(["newsletter"]);
      expect((await state(a.id)).noticeboard).toBe(false); // still following, now off
    });

    it("B: with Newsletter off, re-ticking Newsletter alone records no Noticeboard opt-out", async () => {
      const { a } = await seed();
      await prefs.setMemberEmailPref(admin, a.id, "newsletter", false);
      await prefs.setMarketingByMember(a.id, true, { ...all, noticeboard: false, newsletter: true });
      expect((await rowsOf(a.id)).map((r) => r.category)).toEqual([]);
      expect((await state(a.id)).noticeboard).toBe(true);
    });

    it("a Noticeboard box changed without the script is a choice, both ways", async () => {
      const { a, b } = await seed();
      await prefs.setMarketingByMember(a.id, true, { ...all, noticeboard: false }); // drawn on, posted off
      expect((await rowsOf(a.id)).map((r) => r.category)).toEqual(["noticeboard"]);
      await prefs.setMemberEmailPref(admin, b.id, "newsletter", false);
      await prefs.setMarketingByMember(b.id, true, { ...all, newsletter: false, noticeboard: true }); // drawn off, posted on
      expect((await rowsOf(b.id)).map((r) => r.category).sort()).toEqual(["newsletter", "noticeboard:in"]);
    });

    it("a touched choice (the script's field) sticks both ways, whatever Newsletter does", async () => {
      const { a, b } = await seed();
      await prefs.setMarketingByMember(a.id, true, { ...all, noticeboard: false }, { noticeboard: true });
      await prefs.setMarketingByMember(a.id, true, { ...all, noticeboard: false, newsletter: false }, { noticeboard: false });
      expect((await state(a.id)).noticeboard).toBe(false);
      await prefs.setMarketingByMember(b.id, true, { ...all, newsletter: false }, { noticeboard: true });
      await prefs.setMarketingByMember(b.id, true, { ...all, newsletter: true }, { noticeboard: false });
      expect((await state(b.id)).noticeboard).toBe(true);
      // Untouched while mirrored: no row.
      const { id } = (await db.insert(schema.members).values({ email: "c@example.com", firstName: "C", lastName: "Three", marketingOptIn: true }).returning({ id: schema.members.id }))[0]!;
      await prefs.setMarketingByMember(id, true, { ...all, newsletter: false, noticeboard: false }, { noticeboard: false });
      expect((await rowsOf(id)).map((r) => r.category)).toEqual(["newsletter"]);
    });

    it("both an opt-out and an opt-in row (a merge can leave both): the opt-out wins", async () => {
      const { a, b } = await seed();
      await db.insert(schema.memberEmailPrefs).values([{ memberId: a.id, category: "noticeboard" }, { memberId: a.id, category: "noticeboard:in" }]);
      expect((await state(a.id)).noticeboard).toBe(false);
      expect(await audienceIds(a, b)).toEqual([b.id]);
    });

    it("a repeat save or repeat unsubscribe keeps the original date", async () => {
      const { a } = await seed();
      await prefs.optOutCategory(a.id, "noticeboard");
      await db.update(schema.memberEmailPrefs).set({ createdAt: new Date("2026-01-02T03:04:05Z") });
      await prefs.optOutCategory(a.id, "noticeboard");
      await prefs.setMemberEmailPref(admin, a.id, "noticeboard", false);
      await prefs.setMarketingByMember(a.id, true, { ...all, noticeboard: false }, { noticeboard: true });
      expect((await rowsOf(a.id))[0]!.at.toISOString()).toBe("2026-01-02T03:04:05.000Z");
    });
  });

  describe("the date of a no", () => {
    const aMember = async (email: string) => {
      await db.insert(schema.members).values({ id: admin.id, email: "admin@example.com", firstName: "Ad", lastName: "Min" });
      return (await db.insert(schema.members).values({ email, firstName: "Test", lastName: "Person", marketingOptIn: true }).returning())[0]!;
    };
    const old = new Date("2026-01-01T00:00:00Z");
    const newsletterNo = async (id: string) => (await db.select().from(schema.memberEmailPrefs).where(and(eq(schema.memberEmailPrefs.memberId, id), eq(schema.memberEmailPrefs.category, "newsletter"))))[0]?.createdAt;
    const masterNo = async (id: string) => (await db.select().from(schema.members).where(eq(schema.members.id, id)))[0]!.unsubscribedAt;

    it("does not move when staff change another switch", async () => {
      const m = await aMember("dated@example.com");
      await db.insert(schema.memberEmailPrefs).values({ memberId: m.id, category: "newsletter", createdAt: old });
      await prefs.setMemberEmailPref(admin, m.id, "events", false);
      await prefs.setMemberEmailPref(admin, m.id, "events", true);
      expect(await newsletterNo(m.id)).toEqual(old);
    });

    it.each(["newsletter", null])("an unsubscribe link (%s) dates its first load only, and never undoes a later yes", async (category) => {
      const m = await aMember("link@example.com");
      const noAt = category ? newsletterNo : masterNo;
      const age = () => (category ? db.update(schema.memberEmailPrefs).set({ createdAt: old }).where(eq(schema.memberEmailPrefs.memberId, m.id)) : db.update(schema.members).set({ unsubscribedAt: old }).where(eq(schema.members.id, m.id)));
      const open = (sent: string) => prefs.openUnsubscribeLink(m.id, category as "newsletter" | null, sent);

      expect(await open("one")).toMatchObject({ ok: true, off: true });
      await age();
      expect(await open("one")).toMatchObject({ ok: true, off: true });
      expect(await noAt(m.id)).toEqual(old);

      await prefs.setOwnMarketing({ id: m.id, role: "member" }, true, { newsletter: true });
      expect(await open("one")).toMatchObject({ ok: true, off: false });
      expect(await noAt(m.id) ?? null).toBeNull();

      // A later email's link is a new answer.
      expect(await open("two")).toMatchObject({ ok: true, off: true });
      expect(await noAt(m.id)).toBeTruthy();
    });
  });
});
