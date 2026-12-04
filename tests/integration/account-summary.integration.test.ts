import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * WHAT /account TELLS A PERSON ABOUT THEMSELVES, derived by
 * `getAccountSummary`. Asserted against a real database because each answer is
 * a question about rows in other tables: whether a listing is public (the
 * directory also requires an active membership), how long somebody has been a
 * member (their membership periods, never the day the record was made), and
 * which money control the membership card offers.
 */
describe.skipIf(!hasDb)("the account summary tells the truth about membership (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let account: typeof import("../../src/services/account.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let tierId: string;

  beforeAll(async () => {
    db = await getTestDb();
    account = await import("../../src/services/account.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());

  beforeEach(async () => {
    await resetDb();
    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk-member", name: "UK member", pricePennies: 5000, billingInterval: "year" }).returning();
    tierId = tier!.id;
  });

  const addPerson = async (email: string, extra: Record<string, unknown> = {}) => {
    const [m] = await db
      .insert(schema.members)
      .values({ email, firstName: "Lena", lastName: "Prior", postcode: "BS8 1TH", town: "Bristol", slug: "lena-prior", ...extra })
      .returning({ id: schema.members.id });
    return { id: m!.id, role: "member" as const };
  };

  const d = (s: string) => new Date(s);

  describe("the Find a therapist listing", () => {
    it("does not call a former member listed — the switch is on and the public cannot see them", async () => {
      const actor = await addPerson("former@example.com", { directoryOptIn: true });
      await db.insert(schema.memberships).values({ memberId: actor.id, tierId, status: "lapsed" });

      const s = await account.getAccountSummary(actor);
      // Their CHOICE stands: nothing clears the opt-in when a membership ends,
      // and the toggle on the page keeps showing what they chose.
      expect(s!.directoryListed).toBe(true);
      // …and the page must not present that as being in the directory.
      expect(s!.listingSuspended).toBe(true);
    });

    it("leaves a current member's listing alone", async () => {
      const actor = await addPerson("current@example.com", { directoryOptIn: true });
      await db.insert(schema.memberships).values({ memberId: actor.id, tierId, status: "active" });

      const s = await account.getAccountSummary(actor);
      expect(s!.directoryListed).toBe(true);
      expect(s!.listingSuspended).toBe(false);
    });
  });

  describe("how long they have been a member", () => {
    it("counts the runs, not the gap between them", async () => {
      const actor = await addPerson("lena@example.com");
      await db.insert(schema.memberships).values({ memberId: actor.id, tierId, status: "lapsed" });
      await db.insert(schema.membershipPeriods).values([
        { memberId: actor.id, tierId, startedAt: d("2019-10-01T00:00:00Z"), endedAt: d("2021-10-01T00:00:00Z"), source: "harbour" },
        { memberId: actor.id, tierId, startedAt: d("2023-10-01T00:00:00Z"), endedAt: d("2024-10-01T00:00:00Z"), source: "harbour" },
      ]);

      const s = await account.getAccountSummary(actor, d("2026-08-31T12:00:00Z"));
      // Six years have passed since she joined; she has been a member for three.
      expect(s!.member.memberYears).toBe(3);
      expect(s!.member.memberSinceYear).toBe(2019);
      // The past-tense line her own dashboard prints.
      expect(s!.member.formerTenureLine).toBe("3 years a member, 2019–2024");
    });

    it("dates 'since' from the first run, NOT from the day the row was created", async () => {
      // The member row is made now and the membership began years ago; account
      // age would answer 2026.
      const actor = await addPerson("imported@example.com");
      await db.insert(schema.membershipPeriods).values({ memberId: actor.id, tierId, startedAt: d("2011-04-01T00:00:00Z"), endedAt: null, source: "wp-import" });

      const s = await account.getAccountSummary(actor, d("2026-08-31T12:00:00Z"));
      expect(s!.member.memberSinceYear).toBe(2011);
      expect(s!.member.memberYears).toBe(15);
      // Her run is still open, so there is no past-tense line about her.
      expect(s!.member.formerTenureLine).toBeNull();
    });

    it("says NOTHING, not nought, for somebody who has never been a member", async () => {
      // A contact created by an event booking. "0 years a member" is a sentence
      // about a person it is not about, and the page renders no kicker at all.
      const actor = await addPerson("contact@example.com", { filingState: "contact" });

      const s = await account.getAccountSummary(actor);
      expect(s!.member.memberSince).toBeNull();
      expect(s!.member.memberSinceYear).toBeNull();
      expect(s!.member.memberYears).toBeNull();
      expect(s!.member.formerTenureLine).toBeNull();
    });
  });

  /** The end date has a tense: `ended` tells the page "Ended" from "Ends". */
  describe("the end date's tense", () => {
    it("has ENDED when the date is behind them", async () => {
      const actor = await addPerson("gone@example.com");
      await db.insert(schema.memberships).values({
        memberId: actor.id,
        tierId,
        status: "lapsed",
        renewalType: "manual",
        currentPeriodEnd: d("2024-10-01T00:00:00Z"),
      });

      const s = await account.getAccountSummary(actor, d("2026-09-02T12:00:00Z"));
      expect(s!.membership?.endsOn).toBe("Tue 1 Oct 2024");
      expect(s!.membership?.ended).toBe(true);
    });

    it("has NOT ended when auto-renewal is off but the date is still ahead", async () => {
      // The other half, and the reason this is a date test rather than a status
      // test: a member who turned auto-renewal off is Active and still running.
      const actor = await addPerson("running.out@example.com");
      await db.insert(schema.memberships).values({
        memberId: actor.id,
        tierId,
        status: "active",
        renewalType: "auto",
        cancelAt: d("2027-03-12T00:00:00Z"),
        currentPeriodEnd: d("2027-03-12T00:00:00Z"),
      });

      const s = await account.getAccountSummary(actor, d("2026-09-02T12:00:00Z"));
      expect(s!.membership?.endsOn).toBe("Fri 12 Mar 2027");
      expect(s!.membership?.ended).toBe(false);
    });

    it("has NO end date on Life, and nothing to manage, whatever period end the tier they left gave them", async () => {
      const [life] = await db.insert(schema.membershipTiers).values({ slug: "life", name: "Life member", pricePennies: 0, billingInterval: null }).returning();
      const ahead = await addPerson("moved.to.life@example.com");
      await db.insert(schema.memberships).values({ memberId: ahead.id, tierId: life!.id, status: "active", renewalType: "manual", currentPeriodEnd: d("2027-01-30T00:00:00Z") });
      const behind = await addPerson("moved.long.ago@example.com", { slug: "moved-long-ago" });
      await db.insert(schema.memberships).values({ memberId: behind.id, tierId: life!.id, status: "active", renewalType: "manual", currentPeriodEnd: d("2025-01-30T00:00:00Z") });

      for (const actor of [ahead, behind]) {
        const s = await account.getAccountSummary(actor, d("2026-09-02T12:00:00Z"));
        expect(s!.membership?.status).toBe("Active");
        expect(s!.membership?.endsOn).toBeNull();
        expect(s!.membership?.ended).toBe(false);
        expect(s!.membership?.neverEnds).toBe(true);
        // No "Turn on auto-renewal" on a membership that bills nothing.
        expect(s!.membership?.manageable).toBe(false);
      }
    });

    it("keeps the end date of a Life membership whose renewal was already off", async () => {
      // Moved onto Life after turning auto-renewal off: still `cancelled`, so it
      // ends on its date, and the card says so.
      const [life] = await db.insert(schema.membershipTiers).values({ slug: "life", name: "Life member", pricePennies: 0, billingInterval: null }).returning();
      const actor = await addPerson("cancelled.then.life@example.com");
      await db.insert(schema.memberships).values({ memberId: actor.id, tierId: life!.id, status: "cancelled", renewalType: "auto", cancelAt: d("2027-01-30T00:00:00Z"), currentPeriodEnd: d("2027-01-30T00:00:00Z") });

      const s = await account.getAccountSummary(actor, d("2026-09-02T12:00:00Z"));
      expect(s!.membership?.endsOn).toBe("Sat 30 Jan 2027");
      expect(s!.membership?.ended).toBe(false);
      expect(s!.membership?.neverEnds).toBe(false);
    });
  });

  /**
   * 🛑 "NOTHING CAN RENEW THIS" AND "YOU SWITCHED IT OFF" ARE DIFFERENT
   * ANSWERS. `autoRenews` is false for both a member who switched renewal off
   * and every member the WordPress import creates (no subscription, no card).
   * `awaitingCard` asks what will COLLECT the renewal, not what the column
   * intends (`awaitsCard`, src/lib/membership-renewal.ts): the migrated member's
   * card offers adding a card, and the toggle is drawn only for a member with a
   * subscription.
   */
  describe("awaitingCard — the membership nothing can renew", () => {
    const NOW = d("2026-09-05T12:00:00Z");
    const NEXT_YEAR = d("2027-03-12T00:00:00Z");

    it("flags the migrated member: manual, no subscription, no card", async () => {
      const actor = await addPerson("migrated@example.com");
      await db.insert(schema.memberships).values({
        memberId: actor.id,
        tierId,
        status: "active",
        renewalType: "manual",
        currentPeriodEnd: NEXT_YEAR,
      });

      const s = await account.getAccountSummary(actor, NOW);
      expect(s!.membership?.awaitingCard).toBe(true);
      // And the two facts the card states beside it: it is not auto-renewing,
      // and the date it runs to is real.
      expect(s!.membership?.autoRenews).toBe(false);
      expect(s!.membership?.endsOn).toBe("Fri 12 Mar 2027");
      expect(s!.membership?.ended).toBe(false);
    });

    it("🛑 DOES flag an `auto` membership with no subscription — nothing will collect it", async () => {
      // The shape of the whole WordPress import: `auto`, but its subscription
      // lives in WordPress's own Stripe account and does not come across, so
      // no key being switched on will ever collect it.
      const actor = await addPerson("auto.no.sub@example.com");
      await db.insert(schema.memberships).values({
        memberId: actor.id,
        tierId,
        status: "active",
        renewalType: "auto",
        currentPeriodEnd: NEXT_YEAR,
      });

      const s = await account.getAccountSummary(actor, NOW);
      expect(s!.membership?.awaitingCard).toBe(true);
    });

    it("does NOT flag an auto-renewing membership with a card", async () => {
      const actor = await addPerson("auto@example.com");
      await db.insert(schema.memberships).values({
        memberId: actor.id,
        tierId,
        status: "active",
        renewalType: "auto",
        stripeSubscriptionId: "sub_live",
        cardBrand: "Visa",
        cardLast4: "4242",
        currentPeriodEnd: NEXT_YEAR,
      });

      const s = await account.getAccountSummary(actor, NOW);
      expect(s!.membership?.awaitingCard).toBe(false);
      expect(s!.membership?.autoRenews).toBe(true);
    });

    it("does NOT flag a member who switched renewal OFF — 'won't renew' is true of them", async () => {
      // The distinction the whole field exists for. `cancel_at` is a decision
      // this member made; the migrated member above made none.
      const actor = await addPerson("cancelled@example.com");
      await db.insert(schema.memberships).values({
        memberId: actor.id,
        tierId,
        status: "active",
        renewalType: "manual",
        cancelAt: NEXT_YEAR,
        currentPeriodEnd: NEXT_YEAR,
      });

      const s = await account.getAccountSummary(actor, NOW);
      expect(s!.membership?.awaitingCard).toBe(false);
    });

    it("does NOT flag a granted free year — it has no card BY DESIGN", async () => {
      // No card is taken at join (docs/membership-tiers.md decision 4); the way
      // into paying for year two is the year-one email 60 days out.
      const actor = await addPerson("freeyear@example.com");
      await db.insert(schema.memberships).values({
        memberId: actor.id,
        tierId,
        status: "active",
        renewalType: "manual",
        currentPeriodEnd: d("2027-08-01T00:00:00Z"),
        introductoryUntil: d("2027-08-01T00:00:00Z"),
      });

      const s = await account.getAccountSummary(actor, NOW);
      expect(s!.membership?.inIntroductoryYear).toBe(true);
      expect(s!.membership?.awaitingCard).toBe(false);
    });
  });

  /**
   * 🛑 A PAID-THROUGH CANCELLATION IS STILL A MEMBER. Stripe's
   * `customer.subscription.updated` settlement writes `status: "cancelled"` the
   * moment the member clicks, with `cancel_at` at the end of the period already
   * paid for, so the date decides, not the status.
   */
  describe("a cancellation that is paid through", () => {
    const NOW = d("2026-09-02T12:00:00Z");

    const cancelledMember = async (email: string, ends: Date, extra: Record<string, unknown> = {}) => {
      const actor = await addPerson(email, { directoryOptIn: true });
      await db.insert(schema.memberships).values({
        memberId: actor.id,
        tierId,
        status: "cancelled",
        renewalType: "auto",
        cancelAt: ends,
        currentPeriodEnd: ends,
        ...extra,
      });
      return actor;
    };

    it("is a MEMBER, with an end date still ahead of them", async () => {
      const s = await account.getAccountSummary(await cancelledMember("paid.through@example.com", d("2027-03-12T00:00:00Z")), NOW);
      expect(s!.membership?.status).toBe("Active");
      expect(s!.membership?.endsOn).toBe("Fri 12 Mar 2027");
      expect(s!.membership?.ended).toBe(false);
      // Renewal is off, which the page already says.
      expect(s!.membership?.autoRenews).toBe(false);
      expect(s!.membership?.renewsOn).toBeNull();
    });

    it("becomes a former member once the date passes", async () => {
      const s = await account.getAccountSummary(await cancelledMember("ran.out@example.com", d("2026-01-05T00:00:00Z")), NOW);
      expect(s!.membership?.status).toBe("Former member");
      expect(s!.membership?.endsOn).toBe("Mon 5 Jan 2026");
      expect(s!.membership?.ended).toBe(true);
      expect(s!.listingSuspended).toBe(true);
    });

    // The buttons follow the label: `manageable` unlocks "Turn on
    // auto-renewal", whose route accepts the same live membership this page
    // displays (membership-self-service.integration holds the API half).
    it("offers the buttons — the API accepts a paid-through membership", async () => {
      const s = await account.getAccountSummary(await cancelledMember("buttons.back@example.com", d("2027-03-12T00:00:00Z")), NOW);
      expect(s!.membership?.status).toBe("Active");
      expect(s!.membership?.manageable).toBe(true);
    });

    // Once the paid-for time has run out the API refuses, so no buttons.
    it("does not offer the buttons once the membership has ended", async () => {
      const s = await account.getAccountSummary(await cancelledMember("no.buttons@example.com", d("2026-01-05T00:00:00Z")), NOW);
      expect(s!.membership?.status).toBe("Former member");
      expect(s!.membership?.manageable).toBe(false);
      // And not the payment control either: a paid-through cancellation is the
      // opposite of a join that never paid.
      expect(s!.membership?.awaitingFirstPayment).toBe(false);
    });
  });

  /**
   * THE UNFINISHED JOIN: an abandoned Checkout leaves an account and a
   * `pending`/`auto` membership. The summary asks the predicate `startJoin`
   * resumes with (`isAbandonedJoin`, membership-check.ts), so the card offers the
   * payment only to the state that predicate is safe for.
   */
  describe("the unfinished join", () => {
    it("flags the state an abandoned checkout leaves behind", async () => {
      const actor = await addPerson("abandoned@example.com");
      await db.insert(schema.memberships).values({ memberId: actor.id, tierId, status: "pending", renewalType: "auto" });

      const s = await account.getAccountSummary(actor);
      expect(s!.membership?.awaitingFirstPayment).toBe(true);
      // Not manageable — there is nothing to manage yet; the card offers the
      // payment via the join POST, which needs the tier's form vocabulary.
      expect(s!.membership?.manageable).toBe(false);
      expect(s!.membership?.tierSlug).toBe("uk-member");
    });

    it("does NOT flag an abandoned RENEWAL — the old row makes it not-sole", async () => {
      // A lapsed member who pressed renew and closed the tab holds their old row
      // AND a fresh pending one. They pay through the same signed-in join path,
      // but the card must not call theirs an unfinished join: the predicate's
      // sole-row guard is what keeps a stranger's typed address from resuming it.
      const actor = await addPerson("relapsed@example.com");
      // Two inserts with distinct createdAt, as reality makes them: one
      // values([...]) call stamps both rows the same createdAt, and the
      // summary's newest-first pick becomes a coin toss.
      await db.insert(schema.memberships).values({ memberId: actor.id, tierId, status: "lapsed", createdAt: new Date("2023-01-05T10:00:00Z") });
      await db.insert(schema.memberships).values({ memberId: actor.id, tierId, status: "pending", renewalType: "auto" });

      const s = await account.getAccountSummary(actor);
      expect(s!.membership?.status).toBe("Pending");
      expect(s!.membership?.awaitingFirstPayment).toBe(false);
    });

    it("does NOT flag a pending row that carries a trace of payment", async () => {
      const actor = await addPerson("halfpaid@example.com");
      await db.insert(schema.memberships).values({ memberId: actor.id, tierId, status: "pending", renewalType: "auto", stripeSubscriptionId: "sub_123" });

      expect((await account.getAccountSummary(actor))!.membership?.awaitingFirstPayment).toBe(false);
    });
  });

  /**
   * 🛑 A PENDING FREE-YEAR APPLICATION is quoted the tier's own offer line
   * (`introductoryOfferLine`, as /membership and /join render it), never the
   * full price: applying writes no `current_period_end` and no
   * `introductory_until`, so the Rate row alone would read £35 a year.
   */
  describe("introductoryOffer — the tier's offer, for a card that must not quote the full price", () => {
    it("carries the tier's own line, months and price included", async () => {
      const [freeTier] = await db
        .insert(schema.membershipTiers)
        .values({ slug: "student", name: "Student member", pricePennies: 3500, billingInterval: "year", introductoryFreeMonths: 12 })
        .returning();
      const actor = await addPerson("applicant@example.com");
      await db.insert(schema.memberships).values({
        memberId: actor.id,
        tierId: freeTier!.id,
        status: "pending",
        renewalType: "manual",
        introductoryAppliedAt: new Date("2026-09-05T09:00:00Z"),
      });

      const s = await account.getAccountSummary(actor, d("2026-09-05T12:00:00Z"));
      expect(s!.membership?.introductoryOffer).toBe("Free for your first year, then £35 a year");
      // The plain price is untouched: the offer is an addition.
      expect(s!.membership?.price).toBe("£35");
      // Not IN the free year yet — nothing has been granted.
      expect(s!.membership?.inIntroductoryYear).toBe(false);
    });

    it("is null for a tier that grants nothing, which is most of them", async () => {
      const actor = await addPerson("ordinary@example.com");
      await db.insert(schema.memberships).values({ memberId: actor.id, tierId, status: "active", renewalType: "auto" });

      const s = await account.getAccountSummary(actor, d("2026-09-05T12:00:00Z"));
      expect(s!.membership?.introductoryOffer).toBeNull();
    });
  });
});
