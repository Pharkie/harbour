import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// 🛑 A FIFTH MEMBERSHIP TIER IS A ROW, AND THIS IS THE TEST THAT SAYS SO.
//
// `membership_tiers` is data — adding a tier costs no migration — so nothing in
// the code may have the four seeded slugs, or their prices, typed into it. A tier
// outside a hard-coded four arrives BROKEN rather than merely new: a "—" badge
// in People, a membership report row that can be read and not clicked, a blank
// Tier column in the People CSV, and a People list quoting £50 whatever the
// tiers screen says UK membership costs.
//
// Every assertion below is about ONE tier that does not exist in the seed — a
// £20 concession — because a tester's first act on the tiers screen is to add
// a tier.
describe.skipIf(!hasDb)("a fifth membership tier works everywhere (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let members_: typeof import("../../src/services/members.js");
  let membership: typeof import("../../src/services/membership.js");
  let reports: typeof import("../../src/services/reports.js");
  let exports_: typeof import("../../src/services/exports.js");
  let peopleFilter: typeof import("../../src/lib/people-filter.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000c1", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    members_ = await import("../../src/services/members.js");
    membership = await import("../../src/services/membership.js");
    reports = await import("../../src/services/reports.js");
    exports_ = await import("../../src/services/exports.js");
    peopleFilter = await import("../../src/lib/people-filter.js");
  });
  afterAll(async () => resetDb());

  /** The two tiers this file needs, and one member on each.
   *
   *  UK is here as the CONTROL: an assertion that only looks at the new tier
   *  cannot tell "the concession works" from "every tier reads the same thing",
   *  and the failure this guards against is a tier being singled out. */
  const seedTiers = async () => {
    const [uk] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" })
      .returning();
    // The fifth tier. Cheaper than every seeded paid tier and dearer than the
    // granted one, so it also lands in the MIDDLE of the canonical order rather
    // than conveniently at one end.
    const [concession] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "concession", name: "Concessionary member", pricePennies: 2000, billingInterval: "year" })
      .returning();
    return { uk: uk!, concession: concession! };
  };

  const addMember = async (o: { email: string; name: string; tierId: string; currentPeriodEnd?: Date; renewalType?: "auto" | "manual"; subscription?: string }) => {
    const [m] = await db
      .insert(schema.members)
      .values({ email: o.email, fullName: o.name, firstName: o.name.split(" ")[0]!, lastName: o.name.split(" ")[1] ?? "", accreditation: "UKCP" })
      .returning();
    await db.insert(schema.memberships).values({
      memberId: m!.id,
      tierId: o.tierId,
      status: "active",
      renewalType: o.renewalType ?? "auto",
      // 🛑 `auto` ALONE IS NOT AN AUTO-RENEWER. The
      // reminder cadence and the account card both ask what will actually
      // COLLECT, so a row with no `stripe_subscription_id` is a member nothing is
      // charging — the WordPress import's shape — and is put on the manual
      // cadence deliberately. A fixture that means an auto-renewer says so.
      stripeSubscriptionId: o.subscription ?? null,
      currentPeriodEnd: o.currentPeriodEnd ?? null,
      startedAt: new Date("2026-01-05T00:00:00Z"),
    });
    return m!;
  };

  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "admin@example.com", firstName: "Ad", lastName: "Min" });
  });

  it("gives its members a real badge and a real rate in the People data", async () => {
    const { uk, concession } = await seedTiers();
    await addMember({ email: "cora@example.com", name: "Cora Concession", tierId: concession.id });
    await addMember({ email: "uma@example.com", name: "Uma Uk", tierId: uk.id });

    // The People payload whole (`queryPeople`): `listMembers` cuts each row to
    // what the reader's role reads (staff permissions D1), and this asks about
    // the predicate, not the reader.
    const rows = await members_.queryPeople();
    const cora = rows.find((r) => r.email === "cora@example.com")!;
    const uma = rows.find((r) => r.email === "uma@example.com")!;

    // The badge. A code map that knows only the four shows "—" here, and a
    // tester would call the feature broken.
    expect(cora.tier).toBe("concession");
    expect(cora.tierName).toBe("Concessionary member");
    // The rate, from the row the tiers screen edits — not from a literal.
    expect(cora.tierPricePennies).toBe(2000);
    expect(uma.tierName).toBe("UK member");
    expect(uma.tierPricePennies).toBe(5000);
  });

  it("shows the EDITED price, not a hard-coded one", async () => {
    // 🛑 THE PRICE COMES FROM THE TIER ROW: the People list must not say "£50"
    // for a UK member whatever People → Set membership tiers says.
    const { uk } = await seedTiers();
    await addMember({ email: "uma@example.com", name: "Uma Uk", tierId: uk.id });
    await db.update(schema.membershipTiers).set({ pricePennies: 5500 }).where(eq(schema.membershipTiers.slug, "uk-member"));

    // The People payload whole (`queryPeople`): `listMembers` cuts each row to
    // what the reader's role reads (staff permissions D1), and this asks about
    // the predicate, not the reader.
    const rows = await members_.queryPeople();
    expect(rows.find((r) => r.email === "uma@example.com")!.tierPricePennies).toBe(5500);
  });

  it("offers it in the tier vocabulary, in price order, marked joinable", async () => {
    await seedTiers();
    // The granted case too: no billing interval means the office sets it on the
    // record and nobody can buy it — and it must still be IN the vocabulary, or
    // its members lose their badge and the facet loses its row.
    await db.insert(schema.membershipTiers).values({ slug: "life", name: "Life member", pricePennies: 0, billingInterval: null });

    const tiers = await membership.listTierOptions();
    expect(tiers.map((t) => t.slug)).toEqual(["life", "concession", "uk-member"]);
    // `sort` is the position, so a caller can order without re-deriving the rule.
    expect(tiers.map((t) => t.sort)).toEqual([0, 1, 2]);
    const concession = tiers.find((t) => t.slug === "concession")!;
    expect(concession.name).toBe("Concessionary member");
    expect(concession.pricePennies).toBe(2000);
    expect(concession.joinable).toBe(true);
    expect(tiers.find((t) => t.slug === "life")!.joinable).toBe(false);

    // And the public join page agrees, because it filters this same list rather
    // than repeating the rule in SQL.
    expect((await membership.listJoinableTiers()).map((t) => t.slug)).toEqual(["concession", "uk-member"]);
  });

  it("gets a card on the public Membership page the moment it is featured", async () => {
    // The most visible place for a fixed list: the page's cards come from the
    // rows and a tick (docs/membership-tiers.md build step 7), so a fifth tier
    // appears on it.
    const { concession } = await seedTiers();
    await db
      .update(schema.membershipTiers)
      .set({ featuredOnMembershipPage: true, blurb: "For anyone the standard rate would keep out.", stripePriceId: "price_conc" })
      .where(eq(schema.membershipTiers.id, concession.id));

    const cards = await membership.listMembershipPageTiers();
    // UK is the control: it exists, it is joinable, and it is NOT on the page,
    // because nobody featured it. Featuring is a choice, not a consequence.
    expect(cards.map((t) => t.slug)).toEqual(["concession"]);
    expect(cards[0]).toMatchObject({ name: "Concessionary member", pricePennies: 2000, blurb: "For anyone the standard rate would keep out." });
  });

  it("gives its report row a drill-through that lands on exactly those people", async () => {
    const { uk, concession } = await seedTiers();
    await addMember({ email: "cora@example.com", name: "Cora Concession", tierId: concession.id });
    await addMember({ email: "uma@example.com", name: "Uma Uk", tierId: uk.id });

    const table = await reports.runReport(admin, "membership-breakdown", { now: new Date("2026-06-01T00:00:00Z") });
    const row = table.rows.find((r) => r.cells[0] === "Concessionary member");
    expect(row, "the tier has a member, so it has a row").toBeDefined();
    expect(row!.cells[2]).toBe(1);

    // 🛑 CLICKABLE. Without `drill` the row renders as plain text: a number you
    // could read and not open.
    const drill = row!.drill;
    expect(drill).toBeDefined();
    expect(drill!.to).toBe("people");
    // Narrowed rather than asserted: a `to: "member"` drill's params have no
    // `tier`, and the type says so.
    if (drill?.to !== "people") throw new Error("the membership breakdown drills to the People list");
    const params = drill.params;
    expect(params.tier, "the drill carries the SLUG, which is what People filters on").toBe("concession");

    // One side of the assertion is the real filter: feed the drill's parameters
    // through the predicate the People list uses and check it selects the row
    // the report counted, and only that one.
    // The People payload whole (`queryPeople`): `listMembers` cuts each row to
    // what the reader's role reads (staff permissions D1), and this asks about
    // the predicate, not the reader.
    const rows = await members_.queryPeople();
    const filter = { ...peopleFilter.EMPTY_PEOPLE_FILTERS, statuses: [params.status as never], tiers: [params.tier!] };
    const matched = rows.filter((m) =>
      peopleFilter.matchesPeopleFilter({ ...m, country: m.country ?? null, filingState: m.filingState ?? null }, filter),
    );
    expect(matched.map((m) => m.email)).toEqual(["cora@example.com"]);
  });

  it("names it in the People CSV", async () => {
    const { concession } = await seedTiers();
    const cora = await addMember({ email: "cora@example.com", name: "Cora Concession", tierId: concession.id });

    const people = await exports_.exportPeople(admin, [cora.id]);

    const tierCell = (csv: string) => {
      const [header, ...rows] = csv.split("\n");
      const i = header!.split(",").indexOf("Tier");
      return rows.map((r) => r.split(",")[i]);
    };
    // The tier's own name, never the slug.
    expect(tierCell(people.csv)).toEqual(["Concessionary member"]);
  });

  // ── A SECOND TRAINING-SHAPED TIER ──────────────────────────────────────────
  //
  // 🛑 The free first year is granted by a COLUMN, and the QUESTION that goes
  // with it, "are you still in training?", must follow the tier too: nothing
  // may compare a slug with `student`, whether in `getStudentCheck`, the
  // renewal-reminder email or the member's stated destination. Otherwise a
  // Trainee tier is given a free year and never asked the one question the
  // year is for.
  //
  // Every assertion below is about a tier that is not `student`.
  describe("a second tier that asks whether the member is still training", () => {
    let membership: typeof import("../../src/services/membership.js");
    let reminders: typeof import("../../src/services/renewal-reminders.js");

    const NOW = new Date("2026-07-01T00:00:00Z");
    const DAY = 86_400_000;
    /** 🛑 A RENEWAL IN SIGHT, because the question is only asked when the
     *  answer is about something: it sets the rate for the NEXT renewal, and a
     *  member eleven months out is being asked about nothing. Ten days is
     *  inside every cadence. A null `current_period_end` is a membership with no
     *  renewal at all. */
    const DUE_SOON = new Date(NOW.getTime() + 10 * DAY);

    beforeAll(async () => {
      membership = await import("../../src/services/membership.js");
      reminders = await import("../../src/services/renewal-reminders.js");
    });

    /** UK and International as the destinations a finishing trainee could pick,
     *  and a TRAINEE tier that is not the seeded `student` one. It is the tier
     *  the Society would add for a second training route, and nothing in the code
     *  may know its slug. */
    const seedTraining = async () => {
      const [uk, intl, trainee] = await db
        .insert(schema.membershipTiers)
        .values([
          { slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year", sortOrder: 1 },
          { slug: "intl-member", name: "International member", pricePennies: 6000, billingInterval: "year", sortOrder: 2 },
          { slug: "trainee", name: "Trainee member", pricePennies: 2500, billingInterval: "year", sortOrder: 3, asksStillTraining: true },
        ])
        .returning();
      return { uk: uk!, intl: intl!, trainee: trainee! };
    };

    it("asks its members the question, and a plain tier's members nothing", async () => {
      const { uk, trainee } = await seedTraining();
      const tara = await addMember({ email: "tara@example.com", name: "Tara Trainee", tierId: trainee.id, currentPeriodEnd: DUE_SOON });
      const uma = await addMember({ email: "uma@example.com", name: "Uma Uk", tierId: uk.id, currentPeriodEnd: DUE_SOON });

      const asked = await membership.getStudentCheck({ id: tara.id, role: "member" }, NOW);
      expect(asked.applicable, "the tier says it asks, so its members are asked").toBe(true);
      expect(asked.currentTier).toBe("Trainee member");

      // The control, and the half that was never in doubt: a tier that does not
      // ask must show nothing at all rather than an irrelevant question.
      expect((await membership.getStudentCheck({ id: uma.id, role: "member" }, NOW)).applicable).toBe(false);
    });

    it("offers only tiers that do NOT ask as the answer to “I have finished”", async () => {
      // Two training tiers exist. Neither is where somebody who has FINISHED
      // training moves to, and a rule of "any billing tier but the one you are
      // on" would offer the other one.
      const { trainee } = await seedTraining();
      await db
        .insert(schema.membershipTiers)
        .values({ slug: "student", name: "Student member", pricePennies: 3500, billingInterval: "year", sortOrder: 4, asksStillTraining: true });
      const tara = await addMember({ email: "tara@example.com", name: "Tara Trainee", tierId: trainee.id, currentPeriodEnd: DUE_SOON });

      const slugs = (await membership.getStudentCheck({ id: tara.id, role: "member" }, NOW)).options.map((o) => o.slug);
      expect(slugs).toEqual(["uk-member", "intl-member"]);
    });

    it("sends its members the asking version of the renewal email", async () => {
      // The SECOND copy of the fact — `STUDENT_TIER_SLUG` in
      // lib/renewal-reminders.ts, which decided the template independently of
      // the service above. A Trainee member got the plain notice.
      const { trainee } = await seedTraining();
      await addMember({
        email: "tara@example.com",
        name: "Tara Trainee",
        tierId: trainee.id,
        renewalType: "auto",
        // A real auto-renewer: ten days out is the auto cadence's single band,
        // and without the subscription this member would be on the manual one.
        subscription: "sub_tara",
        currentPeriodEnd: new Date(NOW.getTime() + 10 * DAY),
      });

      const [due] = await reminders.collectDueMembershipReminders(NOW);
      expect(due, "a renewal ten days out is in the auto cadence").toBeDefined();
      expect(reminders.membershipReminderMail(due!).key).toBe("membership-renewal-advance-student");
    });
  });
});
