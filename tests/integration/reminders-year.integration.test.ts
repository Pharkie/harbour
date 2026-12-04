import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
// WHO is re-accrediting in a year is the register's arithmetic, unit-tested in
// tests/unit/ukcp-rounds.test.ts and imported here. WHEN they are told is the
// cadence, restated below like every other.
import { isFiveYearYear } from "../../src/lib/registration-cycle.js";

const hasDb = await testDbAvailable();

/**
 * 🛑 THE GUARD ON THE UNATTENDED SENDERS: A YEAR OF DAILY RUNS.
 *
 * The daily jobs (services/renewal-reminders.ts at 08:00, the lapse notice in
 * services/lapse-memberships.ts at 04:00) send with nobody watching and no
 * limit on how many. What keeps a day's list to the members it is meant for is
 * that every kind is dated off the member's own row (`REMINDER_DATING`), and
 * three code defects turn a dated list into an all-member one:
 *
 *   1. a kind not dated per member (an annual ask keyed on the year alone
 *      selects every active member on one morning);
 *   2. a widened offset (a band that grows takes in everyone inside it, on
 *      the morning it ships);
 *   3. a renamed date-keyed `kind`, so every send already recorded stops
 *      counting and the whole membership reads as unreminded.
 *
 * Each of them fails here, before it ships. The assertions carry no counts and
 * no thresholds: what a member is owed on a given morning is worked out from
 * their own dates and the cadence below, and the run must send exactly that.
 *
 *   - the FIRST run (the morning mail is switched on) reaches exactly the
 *     members already inside a band;
 *   - every later run reaches only the members whose own date put them inside a
 *     band that morning;
 *   - each member receives each stage at most once for each of their own dates
 *     (a period, a card, a life member's cycle), so at most once a year.
 *
 * Only the provider is faked. The collectors, the once-only keys, the template
 * rendering and the `member_communications` writes are the production ones,
 * against a generated membership of 365, one period end on each day of the
 * year.
 */

vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return { ...actual, isEmailConfigured: () => true, sendEmail: async () => ({ ok: true, id: "ses_sim" }) };
});

const DAY = 86_400_000;
const HOUR = 3_600_000;
/** Day 0: a Monday in October, outside the June round's UKCP window and inside
 *  the October round's, so the first run holds both members' own dates and one
 *  shared deadline, and the year after it both rounds' windows. */
const DAY0 = Date.UTC(2026, 9, 12);
/** The production crons (services/jobs.ts): the lapse sweep at 04:00 UTC, the
 *  reminders at 08:00. */
const LAPSE_HOUR = 4;
const REMINDER_HOUR = 8;
const at = (day: number, hour: number) => DAY0 + day * DAY + hour * HOUR;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const pad2 = (n: number) => String(n).padStart(2, "0");
const sameDateNextYear = (ms: number) => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear() + 1, d.getUTCMonth(), d.getUTCDate());
};

/**
 * 🛑 THE CADENCE PRODUCTION SENDS ON, WRITTEN OUT HERE AND NOT IMPORTED.
 *
 * Read from lib/renewal-reminders.ts, a widened offset would widen this test's
 * expectations with it and pass. A cadence change is an Exco decision: it edits
 * the constant there and this table in the same PR, and on its release morning
 * every member between the old band and the new one is owed the new stage at
 * once.
 */
const CADENCE = {
  membership: { auto: [14], manual: [30, 7], freeYear: [60, 30, 7] },
  cardExpiry: [30],
  annualCheck: [30],
  registration: [30, 14, 7],
  /** The five-year heads-up: the first 30 days of the round year it covers. */
  fiveYearHeadsUpDays: 30,
  lapseGraceDays: 30,
} as const;

type Family = "membership" | "cardExpiry" | "annualCheck" | "registration" | "fiveYearHeadsUp" | "lapse";
const REMINDER_FAMILIES: readonly Family[] = ["membership", "cardExpiry", "annualCheck", "registration", "fiveYearHeadsUp"];

/** Which reminder a stored `kind` records. A kind with none of these prefixes
 *  is one this simulation cannot date, and fails as a send nobody was owed. */
const FAMILY_BY_PREFIX: readonly (readonly [string, Family])[] = [
  ["renewal:membership:", "membership"],
  ["card-expiry:", "cardExpiry"],
  ["renewal:annual-check:", "annualCheck"],
  ["renewal:registration:", "registration"],
  ["renewal:reaccreditation-heads-up:", "fiveYearHeadsUp"],
  ["membership-lapsed:", "lapse"],
];
const familyOf = (kind: string | null): Family | null => FAMILY_BY_PREFIX.find(([p]) => kind?.startsWith(p))?.[1] ?? null;

type Shape = "auto" | "imported" | "manual" | "freeYear" | "freeYearCarded" | "life" | "overdue";

/** One member as the world knows them. The test moves this forward (renewals,
 *  replaced cards, lapses) and mirrors each change into the database. */
type SimMember = {
  label: string;
  email: string;
  shape: Shape;
  memberId: string;
  membershipId: string;
  active: boolean;
  /** `memberships.current_period_end`. Null for a life member. */
  end: number | null;
  /** `memberships.introductory_until`, for a free first year. */
  freeYearUntil: number | null;
  hasSubscription: boolean;
  /** The saved card's printed month (1-12) and year. */
  card: { month: number; year: number } | null;
  /** `memberships.started_at`, for a life member's anniversary. */
  startedAt: number | null;
  /** Renews on the day the period ends; otherwise lapses after the grace. */
  renews: boolean;
  ukcp: boolean;
  /** `members.ukcp_round`: whose deadline a registrant's reminder counts down to. */
  round: "june" | "october";
  /** `members.ukcp_first_registered`, which sets a registrant's five-year years. */
  firstRegistered: string | null;
};

/** What a member is owed: the band they are inside and the date it counts
 *  down to (`offset` null for the lapse notice, which follows the date). */
type Owed = { offset: number | null; target: number };
const describeOwed = (o: Owed) => (o.offset === null ? `ended ${iso(o.target)}` : `T-${o.offset} before ${iso(o.target)}`);

/** The band of `offsets` that `now` sits in for `target`. Restated, not
 *  imported (`dueOffset`), for the reason the cadence is: a band computed
 *  wrongly there must not be computed wrongly here too. */
function band(offsets: readonly number[], target: number, now: number): number | null {
  const days = Math.ceil((target - now) / DAY);
  if (days <= 0) return null;
  const sorted = [...offsets].sort((a, b) => b - a);
  for (let i = 0; i < sorted.length; i++) if (days <= sorted[i]! && days > (sorted[i + 1] ?? 0)) return sorted[i]!;
  return null;
}

/** A life member's cycle closes on their next anniversary, today's included. */
function nextAnniversary(startedAt: number, now: number): number {
  const s = new Date(startedAt);
  const today = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  const thisYear = Date.UTC(new Date(now).getUTCFullYear(), s.getUTCMonth(), s.getUTCDate());
  return thisYear >= today ? thisYear : Date.UTC(new Date(now).getUTCFullYear() + 1, s.getUTCMonth(), s.getUTCDate());
}

/** What `m`'s own dates say they are owed of `family` at `now`, or null. */
function owed(m: SimMember, family: Family, now: number): Owed | null {
  const within = (offsets: readonly number[], target: number): Owed | null => {
    const offset = band(offsets, target, now);
    return offset === null ? null : { offset, target };
  };
  switch (family) {
    case "membership": {
      if (!m.active || m.end === null) return null;
      // A free year with a card added is an auto-renewal: the subscription
      // decides before the free year does.
      const freeYear = m.freeYearUntil !== null && m.end <= m.freeYearUntil;
      return within(m.hasSubscription ? CADENCE.membership.auto : freeYear ? CADENCE.membership.freeYear : CADENCE.membership.manual, m.end);
    }
    case "cardExpiry":
      // A card is good through the last day of its printed month.
      return m.active && m.hasSubscription && m.card ? within(CADENCE.cardExpiry, Date.UTC(m.card.year, m.card.month, 1)) : null;
    case "annualCheck":
      return m.active && m.startedAt !== null ? within(CADENCE.annualCheck, nextAnniversary(m.startedAt, now)) : null;
    case "registration": {
      // The June round's year closes on 31 May and the renewal is due by
      // 30 June; the October round's closes on 30 September, due by 31
      // October. The same date for every registrant in a round, member or not.
      if (!m.ukcp) return null;
      const year = new Date(now).getUTCFullYear();
      const [opens, deadline] = m.round === "june" ? [Date.UTC(year, 5, 1), Date.UTC(year, 5, 30)] : [Date.UTC(year, 9, 1), Date.UTC(year, 9, 31)];
      return now >= opens ? within(CADENCE.registration, deadline) : null;
    }
    case "fiveYearHeadsUp": {
      // The round year now running began on 1 June (or 1 October) of this
      // calendar year or the last; it is named for the year it ends in. Told
      // in its first 30 days when it is one of the registrant's five-year years.
      if (!m.ukcp || !m.firstRegistered) return null;
      const d = new Date(now);
      const month = m.round === "june" ? 5 : 9;
      const begun = Date.UTC(d.getUTCFullYear(), month, 1) <= now ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
      if (!isFiveYearYear(begun + 1, m.firstRegistered, m.round)) return null;
      return within([CADENCE.fiveYearHeadsUpDays], Date.UTC(begun, month, 1) + CADENCE.fiveYearHeadsUpDays * DAY);
    }
    case "lapse":
      if (!m.active || m.end === null || m.shape === "life") return null;
      return now >= m.end + CADENCE.lapseGraceDays * DAY ? { offset: null, target: m.end } : null;
  }
}

/**
 * 🛑 THE ONCE-ONLY KEYS AS `member_communications` HOLDS THEM, written out and
 * not built with the functions in lib/renewal-reminders.ts. These strings are
 * what the deployed version has already stored; a key that changes shape makes
 * every one of those rows stop counting. A deliberate change ships with a
 * migration rewriting the stored rows, and this function changes with it.
 */
function storedKind(m: SimMember, family: Family, o: Owed): string {
  switch (family) {
    case "membership":
      return `renewal:membership:${m.hasSubscription ? "auto" : "manual"}:T-${o.offset}:${new Date(o.target).getUTCFullYear()}`;
    case "cardExpiry":
      return `card-expiry:T-${o.offset}:${m.card!.year}-${pad2(m.card!.month)}`;
    case "annualCheck":
      return `renewal:annual-check:T-${o.offset}:${iso(o.target)}`;
    case "registration":
      return `renewal:registration:T-${o.offset}:${new Date(o.target).getUTCFullYear()}`;
    case "fiveYearHeadsUp":
      // The year the re-accreditation covers, which ends the calendar year
      // after the one its window falls in.
      return `renewal:reaccreditation-heads-up:${new Date(o.target).getUTCFullYear() + 1}`;
    case "lapse":
      return `membership-lapsed:${m.membershipId}:${iso(o.target)}`;
  }
}

/** A permutation of 1..365 (263 shares no factor with 365), so the dates below
 *  cover every day of the year once and the shapes are spread across it. */
const spread = (i: number) => 1 + ((i * 263) % 365);

/** The membership: one member for each day of the year, in roughly the
 *  Society's proportions. A member a day is what the three defects need: each
 *  one sends to somebody on a morning their own dates do not give them, and
 *  every morning has somebody entering a band. Twice the members is twice the
 *  queries the collectors make (one per member in a band, per morning) and no
 *  morning the test does not already hold. Suppressed shapes
 *  (cancelling, a failing card, a payment awaiting the bank) are left to
 *  renewal-reminders.integration.test.ts; this is about dating. */
function generateMembership(): Omit<SimMember, "memberId" | "membershipId">[] {
  const out: Omit<SimMember, "memberId" | "membershipId">[] = [];
  for (let i = 0; i < 365; i++) {
    const shape: Shape =
      i < 156 ? "auto" : i < 260 ? "imported" : i < 323 ? "manual" : i < 339 ? "freeYear" : i < 344 ? "freeYearCarded" : i < 357 ? "life" : "overdue";
    // Charged by a subscription: an auto-renewer, and a free year with a card
    // added, whose subscription is anchored on the free year's end.
    const subscribed = shape === "auto" || shape === "freeYearCarded";
    const end = DAY0 + spread(i) * DAY;
    // A card printed 0-47 months after October 2026, so some run out inside
    // the first month and are owed a notice on the first run.
    const printed = 2026 * 12 + 9 + ((i * 7) % 48);
    const life = new Date(Date.UTC(2025, 0, 1) + (spread(i) - 1) * DAY);
    out.push({
      label: `${shape}-${i}`,
      email: `${shape}-${i}@example.org`,
      shape,
      active: true,
      end: shape === "life" ? null : shape === "overdue" ? DAY0 - (3 + ((i * 11) % 60)) * DAY : end,
      freeYearUntil: shape === "freeYear" || shape === "freeYearCarded" ? end : null,
      hasSubscription: subscribed,
      card: subscribed ? { month: (printed % 12) + 1, year: Math.floor(printed / 12) } : null,
      startedAt: shape === "life" ? Date.UTC(1995 + (i % 25), life.getUTCMonth(), life.getUTCDate()) : null,
      renews: subscribed || (shape === "imported" && i % 10 !== 0) || (shape === "manual" && i % 8 !== 0) || (shape === "freeYear" && i % 2 === 0),
      ukcp: i % 5 === 1,
      // A third of the registrants in the October round.
      round: i % 15 === 6 ? "october" : "june",
      // Two thirds of the registrants on the register, first registered in a
      // spread of years, so some re-accredit in each year the run covers.
      firstRegistered: i % 5 === 1 && i % 3 !== 0 ? `${2008 + (i % 13)}-${i % 15 === 6 ? "10" : "06"}-15` : null,
    });
  }
  return out;
}

describe.skipIf(!hasDb)("a year of daily reminder runs (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let reminders: typeof import("../../src/services/renewal-reminders.js");
  let lapse: typeof import("../../src/services/lapse-memberships.js");
  let orm: typeof import("drizzle-orm");

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    reminders = await import("../../src/services/renewal-reminders.js");
    lapse = await import("../../src/services/lapse-memberships.js");
    orm = await import("drizzle-orm");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => resetDb());

  async function seedMembership(): Promise<SimMember[]> {
    const [billed] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, currency: "gbp", billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    const [granted] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "life", name: "Life member", pricePennies: 0, currency: "gbp", billingInterval: null })
      .returning({ id: schema.membershipTiers.id });

    const world = generateMembership();
    const people = await db
      .insert(schema.members)
      .values(world.map((w, i) => ({ email: w.email, firstName: "Member", lastName: String(i), ukcpRegistered: w.ukcp, ukcpRound: w.round, ukcpFirstRegistered: w.firstRegistered })))
      .returning({ id: schema.members.id, email: schema.members.email });
    const memberIdByEmail = new Map(people.map((p) => [p.email, p.id]));

    const rows = await db
      .insert(schema.memberships)
      .values(
        world.map((w) => ({
          memberId: memberIdByEmail.get(w.email)!,
          tierId: w.shape === "life" ? granted!.id : billed!.id,
          status: "active" as const,
          // The WordPress import's shape: `auto` with nothing collecting, which
          // the collector puts on the manual cadence. Card capture writes `auto`
          // beside the subscription it starts.
          renewalType: w.hasSubscription || w.shape === "imported" ? ("auto" as const) : ("manual" as const),
          stripeSubscriptionId: w.hasSubscription ? `sub_${w.label}` : null,
          currentPeriodEnd: w.end === null ? null : new Date(w.end),
          introductoryUntil: w.freeYearUntil === null ? null : new Date(w.freeYearUntil),
          startedAt: w.startedAt === null ? null : new Date(w.startedAt),
          cardBrand: w.card ? "visa" : null,
          cardLast4: w.card ? "4242" : null,
          cardExpMonth: w.card?.month ?? null,
          cardExpYear: w.card?.year ?? null,
        })),
      )
      .returning({ id: schema.memberships.id, memberId: schema.memberships.memberId });
    const membershipIdByMember = new Map(rows.map((r) => [r.memberId, r.id]));

    return world.map((w) => {
      const memberId = memberIdByEmail.get(w.email)!;
      return { ...w, memberId, membershipId: membershipIdByMember.get(memberId)! };
    });
  }

  /** The world moving on overnight: a renewer's period rolls a year on the day
   *  it ends, and a card is reissued three years on when it runs out. */
  async function overnight(members: SimMember[], now: number) {
    for (const m of members) {
      if (m.active && m.renews && m.end !== null && m.end <= now) {
        m.end = sameDateNextYear(m.end);
        await db.update(schema.memberships).set({ currentPeriodEnd: new Date(m.end) }).where(orm.eq(schema.memberships.id, m.membershipId));
      }
      if (m.card && Date.UTC(m.card.year, m.card.month, 1) <= now) {
        m.card = { ...m.card, year: m.card.year + 3 };
        await db.update(schema.memberships).set({ cardExpYear: m.card.year }).where(orm.eq(schema.memberships.id, m.membershipId));
      }
    }
  }

  /**
   * Run the two daily jobs for `days` mornings and hold every one of them to
   * what the members' own dates say. `firstRun` makes day 0 the morning mail is
   * switched on, owed everybody already inside a band; otherwise day 0 is an
   * ordinary morning, owed only the members entering one.
   */
  async function simulate(members: SimMember[], days: number, firstRun: boolean) {
    const byId = new Map(members.map((m) => [m.memberId, m]));
    const everSent = new Set<string>();
    const reached = new Set<string>();
    const familiesSent = new Set<Family>();
    const seenRows = new Set<string>();
    let watermark = new Date(0);

    /** Rows written since the last read. */
    async function newRows() {
      const rows = await db
        .select({ id: schema.memberCommunications.id, memberId: schema.memberCommunications.memberId, kind: schema.memberCommunications.kind, sentAt: schema.memberCommunications.sentAt })
        .from(schema.memberCommunications)
        .where(orm.gte(schema.memberCommunications.sentAt, watermark));
      const fresh = rows.filter((r) => !seenRows.has(r.id));
      for (const r of fresh) {
        seenRows.add(r.id);
        if (r.sentAt > watermark) watermark = r.sentAt;
      }
      return fresh;
    }
    // History seeded before the run is not a send of this run.
    await newRows();

    for (let day = 0; day < days; day++) {
      const morning = `day ${day} (${iso(at(day, 0))})${day === 0 && firstRun ? ", the first run" : ""}`;
      const expected = new Map<string, string>();
      const sent = new Set<string>();
      const strays: string[] = [];
      const twice: string[] = [];

      const owe = (families: readonly Family[], hour: number) => {
        for (const m of members) {
          for (const f of families) {
            const now = at(day, hour);
            const o = owed(m, f, now);
            if (!o) continue;
            // Inside the same band yesterday: owed then, not now.
            const before = owed(m, f, now - DAY);
            if (!(day === 0 && firstRun) && before && describeOwed(before) === describeOwed(o)) continue;
            expected.set(`${m.memberId}|${f}|${describeOwed(o)}`, `${m.label} ${f} ${describeOwed(o)}`);
          }
        }
      };
      const tally = async (families: readonly Family[], hour: number) => {
        for (const r of await newRows()) {
          const m = byId.get(r.memberId);
          const f = familyOf(r.kind);
          const o = m && f && families.includes(f) ? owed(m, f, at(day, hour)) : null;
          if (!m || !f || !o) {
            strays.push(`${m?.label ?? r.memberId}: ${r.kind}`);
            continue;
          }
          const key = `${m.memberId}|${f}|${describeOwed(o)}`;
          if (everSent.has(key)) twice.push(`${m.label} ${f} ${describeOwed(o)} (${r.kind})`);
          everSent.add(key);
          sent.add(key);
          reached.add(m.memberId);
          familiesSent.add(f);
        }
      };

      await overnight(members, at(day, 0));

      owe(["lapse"], LAPSE_HOUR);
      await lapse.runLapseMemberships({ now: new Date(at(day, LAPSE_HOUR)), force: true });
      await tally(["lapse"], LAPSE_HOUR);
      for (const m of members) if (owed(m, "lapse", at(day, LAPSE_HOUR))) m.active = false;

      owe(REMINDER_FAMILIES, REMINDER_HOUR);
      await reminders.runRenewalReminders(new Date(at(day, REMINDER_HOUR)));
      await tally(REMINDER_FAMILIES, REMINDER_HOUR);

      const unowed = [...sent].filter((k) => !expected.has(k)).map((k) => k.split("|").slice(1).join(" "));
      const missed = [...expected.keys()].filter((k) => !sent.has(k)).map((k) => expected.get(k)!);
      const some = (xs: string[]) => `${xs.length}${xs.length ? ` (${xs.slice(0, 6).join("; ")}${xs.length > 6 ? "; …" : ""})` : ""}`;
      const problems = [
        strays.length && `sent with no band of the member's own date: ${some(strays)}`,
        unowed.length && `sent on a morning that was not the member's: ${some(unowed)}`,
        twice.length && `sent twice for one date: ${some(twice)}`,
        missed.length && `owed and not sent: ${some(missed)}`,
      ].filter(Boolean);
      expect(problems, morning).toEqual([]);
    }
    return { reached, familiesSent };
  }

  it(
    "🛑 from the morning mail goes on: the first run reaches exactly the members inside a band, and every later run only those whose own date put them in one",
    async () => {
      const members = await seedMembership();
      const { reached, familiesSent } = await simulate(members, 365, true);

      // Not vacuous: every kind went out during the year, and every member was
      // reached by at least one of them, so no member needs an all-member ask.
      expect([...familiesSent].sort()).toEqual(["annualCheck", "cardExpiry", "fiveYearHeadsUp", "lapse", "membership", "registration"]);
      const unreached = members.filter((m) => !reached.has(m.memberId)).map((m) => m.label);
      expect(unreached, "members who went a whole year with nothing").toEqual([]);
    },
    900_000,
  );

  it(
    "🛑 on a release morning, every reminder the deployed version recorded still counts",
    async () => {
      const members = await seedMembership();

      // The history the deployed version wrote: everyone who entered a band
      // before day 0 was reminded on that morning, under the key as stored. The
      // collector checks only the current band's key, so that is the row seeded.
      const history: { memberId: string; subject: string; channel: "email"; kind: string; sentBy: string }[] = [];
      for (const m of members) {
        for (const f of ["lapse", ...REMINDER_FAMILIES] as const) {
          const hour = f === "lapse" ? LAPSE_HOUR : REMINDER_HOUR;
          const o = owed(m, f, at(0, hour));
          const before = owed(m, f, at(-1, hour));
          if (!o || !before || describeOwed(o) !== describeOwed(before)) continue;
          history.push({ memberId: m.memberId, subject: "Sent before the release", channel: "email", kind: storedKind(m, f, o), sentBy: "system" });
          if (f === "lapse") {
            m.active = false;
            await db.update(schema.memberships).set({ status: "lapsed" }).where(orm.eq(schema.memberships.id, m.membershipId));
          }
        }
      }
      expect(history.length, "the release morning needs reminders already on record to test").toBeGreaterThan(0);
      await db.insert(schema.memberCommunications).values(history);

      await simulate(members, 7, false);
    },
    300_000,
  );

  it("models every kind the daily reminders job sends, and how each is dated", () => {
    // A kind added to the job without a model here would be sent and never
    // checked. Whoever adds one says how it is dated, in REMINDER_DATING, and
    // gives it a band in this file.
    expect(reminders.REMINDER_DATING).toEqual({ membership: "own-row", cardExpiry: "own-row", registration: "shared-date", annualCheck: "own-row", fiveYearHeadsUp: "shared-date" });
    expect(Object.keys(reminders.LIVE_SOURCES).sort()).toEqual([...REMINDER_FAMILIES].sort());
  });
});
