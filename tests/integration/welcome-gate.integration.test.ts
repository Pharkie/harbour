import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * NOBODY HEARS "YOUR RENEWAL IS DUE", OR LAPSES, BEFORE THEY COULD SIGN IN.
 *
 * A member who came across from WordPress with an active membership holds no
 * password until their cut-over welcome has gone (services/welcome-gate.ts).
 * Every reminder kind and the lapse job wait for it; once it has gone, the
 * ordinary rules apply, and members who joined in Harbour never wait at all.
 */

const DAY = 86_400_000;

type State = "awaiting welcome" | "welcomed" | "joined in Harbour";

describe.skipIf(!hasDb)("the welcome gate on reminders and lapse (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let reminders: typeof import("../../src/services/renewal-reminders.js");
  let lapse: typeof import("../../src/services/lapse-memberships.js");
  let paidTier: string;
  let lifeTier: string;
  let n = 0;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    reminders = await import("../../src/services/renewal-reminders.js");
    lapse = await import("../../src/services/lapse-memberships.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [p] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    const [l] = await db.insert(schema.membershipTiers).values({ slug: "life", name: "Life", pricePennies: 0, billingInterval: null }).returning({ id: schema.membershipTiers.id });
    paidTier = p!.id;
    lifeTier = l!.id;
  });

  type Fixture = {
    state: State;
    status?: "active" | "lapsed";
    life?: boolean;
    end?: Date | null;
    startedAt?: Date;
    ukcp?: { round: "june" | "october"; firstRegistered: string | null };
    invitedAt?: Date;
  };

  async function person(f: Fixture): Promise<string> {
    n += 1;
    const [m] = await db
      .insert(schema.members)
      .values({
        email: `member${n}@example.org`,
        firstName: "Hana",
        lastName: `Becker${n}`,
        sourceRef: f.state === "joined in Harbour" ? null : `wp:user:${n}`,
        ukcpRegistered: f.ukcp != null,
        ...(f.ukcp ? { ukcpRound: f.ukcp.round, ukcpFirstRegistered: f.ukcp.firstRegistered } : {}),
      })
      .returning({ id: schema.members.id });
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId: f.life ? lifeTier : paidTier,
      status: f.status ?? "active",
      renewalType: "manual",
      currentPeriodEnd: f.end ?? null,
      startedAt: f.startedAt ?? new Date("2020-01-01T00:00:00Z"),
    });
    if (f.state === "welcomed") {
      await db.insert(schema.memberOnboarding).values({ memberId: m!.id, invitedAt: f.invitedAt ?? new Date("2026-01-01T00:00:00Z") });
    }
    return m!.id;
  }

  // Each reminder kind: a member due it on `now`, and the collector that asks.
  const KINDS: { kind: string; now: Date; fixture: Omit<Fixture, "state">; collect: (now: Date) => Promise<{ memberId: string }[]> }[] = [
    {
      kind: "membership renewal",
      now: new Date("2026-07-01T08:00:00Z"),
      fixture: { end: new Date(Date.parse("2026-07-01T08:00:00Z") + 20 * DAY) },
      collect: (now) => reminders.collectDueMembershipReminders(now),
    },
    {
      kind: "annual check",
      now: new Date("2026-07-01T00:00:00Z"),
      fixture: { life: true, startedAt: new Date(Date.UTC(2014, 6, 31)) },
      collect: (now) => reminders.collectDueAnnualChecks(now),
    },
    {
      kind: "UKCP registration",
      now: new Date("2026-06-20T08:00:00Z"),
      fixture: { end: new Date("2027-03-01T00:00:00Z"), ukcp: { round: "june", firstRegistered: "2018-06-01" } },
      collect: (now) => reminders.collectDueRegistrationReminders(now),
    },
    {
      kind: "UKCP five-year heads-up",
      now: new Date("2026-10-01T08:00:00Z"),
      fixture: { end: new Date("2027-03-01T00:00:00Z"), ukcp: { round: "october", firstRegistered: "2012-10-01" } },
      collect: (now) => reminders.collectDueReaccreditationHeadsUps(now),
    },
  ];
  const STATES: { state: State; reminded: boolean }[] = [
    { state: "awaiting welcome", reminded: false },
    { state: "welcomed", reminded: true },
    { state: "joined in Harbour", reminded: true },
  ];

  for (const k of KINDS) {
    for (const s of STATES) {
      it(`${k.kind}: ${s.state} → ${s.reminded ? "reminded" : "not reminded"}`, async () => {
        const id = await person({ ...k.fixture, state: s.state });
        const due = (await k.collect(k.now)).map((d) => d.memberId);
        expect(due.includes(id)).toBe(s.reminded);
      });
    }
  }

  it("the next run after the welcome reminds them: the windows are ranges", async () => {
    const k = KINDS[0]!;
    const id = await person({ ...k.fixture, state: "awaiting welcome" });
    expect((await k.collect(k.now)).map((d) => d.memberId)).not.toContain(id);
    await db.insert(schema.memberOnboarding).values({ memberId: id, invitedAt: new Date(k.now.getTime() - 3_600_000) });
    expect((await k.collect(new Date(k.now.getTime() + DAY))).map((d) => d.memberId)).toContain(id);
  });

  it("an imported member whose membership has already lapsed is unaffected", async () => {
    const id = await person({ state: "awaiting welcome", status: "lapsed", ukcp: { round: "june", firstRegistered: "2018-06-01" } });
    expect((await reminders.collectDueRegistrationReminders(new Date("2026-06-20T08:00:00Z"))).map((d) => d.memberId)).toContain(id);
  });

  describe("lapse", () => {
    const NOW = new Date("2026-12-01T12:00:00Z");
    const ago = (days: number): Date => new Date(NOW.getTime() - days * DAY);
    const LAPSE: { name: string; fixture: Fixture; lapses: boolean }[] = [
      { name: "awaiting welcome, a year past its end", fixture: { state: "awaiting welcome", end: ago(400) }, lapses: false },
      { name: "joined in Harbour, past grace", fixture: { state: "joined in Harbour", end: ago(40) }, lapses: true },
      { name: "welcomed before the end, past grace", fixture: { state: "welcomed", end: ago(40), invitedAt: ago(100) }, lapses: true },
      { name: "welcomed after the end, grace from the welcome not yet run", fixture: { state: "welcomed", end: ago(400), invitedAt: ago(10) }, lapses: false },
      { name: "welcomed after the end, grace from the welcome run out", fixture: { state: "welcomed", end: ago(400), invitedAt: ago(31) }, lapses: true },
    ];
    for (const c of LAPSE) {
      it(`${c.name} → ${c.lapses ? "lapses" : "stays active"}`, async () => {
        const id = await person(c.fixture);
        const preview = await lapse.previewLapseMemberships({ now: NOW });
        const report = await lapse.runLapseMemberships({ now: NOW, force: true });
        expect(report.lapsed).toBe(c.lapses ? 1 : 0);
        expect(preview).toHaveLength(c.lapses ? 1 : 0);
        if (c.fixture.state === "awaiting welcome") expect(report.skipped.awaitingWelcome).toBe(1);
        const [ms] = await db.select({ status: schema.memberships.status }).from(schema.memberships);
        expect(ms?.status).toBe(c.lapses ? "lapsed" : "active");
        expect(id).toBeTruthy();
      });
    }
  });
});
