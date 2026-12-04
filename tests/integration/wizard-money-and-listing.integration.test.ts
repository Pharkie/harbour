import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { eq as drizzleEq } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * WHAT THE WIZARD LETS A MEMBER FINISH WITH, AND WHAT IT ASKS FIRST.
 *
 * 🛑 "RENEWAL COMPLETE" IS NOT COSMETIC: `hasConfirmedThisCycle` stops the
 * renewal reminders for the cycle and `requiredActionFor` stops funnelling the
 * member at sign-in, so the two mechanisms that would catch a mistake are the two
 * the press switches off. A member who finishes with nothing collecting, or
 * listed nowhere having asked to be listed, finds out a year later.
 *
 * 🛑 AND THE KEYS ARE STUBBED LIVE ON PURPOSE. `wizardCompleteness` draws no gap
 * the member cannot close, so with Stripe dormant the payment gap correctly does
 * not exist, which would make every assertion below vacuous.
 */
const hasDb = await testDbAvailable();

const DAY = 86_400_000;

describe.skipIf(!hasDb)("what the wizard lets a member finish with (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let wizard: typeof import("../../src/services/member-wizard.js");
  let membership: typeof import("../../src/services/membership.js");

  beforeAll(async () => {
    // Before the service modules load: services/stripe.ts reads the key once, at
    // module scope.
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_harbour_fake");
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    wizard = await import("../../src/services/member-wizard.js");
    membership = await import("../../src/services/membership.js");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await resetDb();
  });

  let billedTier: string;
  let pricelessTier: string;
  let lifeTier: string;
  beforeEach(async () => {
    await resetDb();
    // 🛑 A STRIPE PRICE ON THE BILLED TIER. Without one `ownCardCaptureUrl`
    // answers `no_price` and the member cannot put a card on file however hard
    // they try — so the gap is correctly not drawn, and a test that forgot this
    // would pass for the wrong reason.
    const [billed] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk", name: "UK member", pricePennies: 5000, billingInterval: "year", stripePriceId: "price_fake_uk" })
      .returning({ id: schema.membershipTiers.id });
    billedTier = billed!.id;
    const [priceless] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-nopricE".toLowerCase(), name: "UK member (no Price)", pricePennies: 5000, billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    pricelessTier = priceless!.id;
    const [life] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "life", name: "Life member", pricePennies: 0, billingInterval: null })
      .returning({ id: schema.membershipTiers.id });
    lifeTier = life!.id;
  });

  let n = 0;
  type Opts = {
    renewalType?: "auto" | "manual";
    /** Days from now to `current_period_end`. Negative is overdue. */
    endsInDays?: number;
    hasCard?: boolean;
    hasSubscription?: boolean;
    tier?: "billed" | "priceless" | "life";
    /** A placeable home address. False leaves a member nowhere to be found. */
    placeable?: boolean;
    /** "In person and online", or online only — which decides whether 3C exists. */
    onlineOnly?: boolean;
    /**
     * A GRANTED free year that is ending — `introductory_until` stamped at the
     * period end, which is what `isFirstYearEnding` recognises (the seed's
     * `freeyear-ending@`). Nothing has collected them yet and nothing will.
     */
    introYear?: boolean;
  };
  const member = async (opts: Opts = {}): Promise<{ id: string; actor: { id: string; role: "member" } }> => {
    n += 1;
    const [m] = await db
      .insert(schema.members)
      .values({
        firstName: `Wiz${n}`,
        lastName: "Test",
        email: `wiz${n}@example.org`,
        address: "1 Test Street",
        country: "United Kingdom",
        ...(opts.placeable === false ? {} : { town: "London", postcode: "N5" }),
        ...(opts.onlineOnly ? { settings: ["Online"] } : {}),
      })
      .returning({ id: schema.members.id });
    const id = m!.id;
    const periodEnd = opts.tier === "life" ? null : new Date(Date.now() + (opts.endsInDays ?? 20) * DAY);
    await db.insert(schema.memberships).values({
      memberId: id,
      tierId: opts.tier === "life" ? lifeTier : opts.tier === "priceless" ? pricelessTier : billedTier,
      status: "active",
      renewalType: opts.renewalType ?? "manual",
      startedAt: new Date(Date.now() - 300 * DAY),
      currentPeriodEnd: periodEnd,
      ...(opts.introYear && periodEnd ? { introductoryUntil: periodEnd } : {}),
      ...(opts.hasCard ? { cardBrand: "visa", cardLast4: "4242" } : {}),
      ...(opts.hasSubscription ? { stripeSubscriptionId: `sub_fake_${n}` } : {}),
    });
    return { id, actor: { id, role: "member" } };
  };

  const gapSteps = async (actor: { id: string; role: "member" }, mode: "welcome" | "renew"): Promise<string[]> =>
    (await wizard.wizardCompleteness(actor, mode)).gaps.map((g) => g.step);

  describe("“Renewal complete” is not said to a member who has arranged no payment", () => {
    it("🛑 the manual renewer who reproduced it cannot submit", async () => {
      // Billable tier, manual, no card, no subscription: every other question
      // answered, and the round would still leave nothing to collect.
      const m = await member({ renewalType: "manual" });
      const { complete, gaps } = await wizard.wizardCompleteness(m.actor, "renew");
      expect(complete, "the round must not be recordable").toBe(false);
      expect(gaps.map((g) => g.step)).toContain("card");
      // It names a step they can press, and says what is wrong in their words.
      const gap = gaps.find((g) => g.step === "card")!;
      expect(gap.href).toBe("/renew/step/card");
      expect(gap.detail).toMatch(/collect your renewal/i);
    });

    it("🛑 and so does the `auto` member with no subscription", async () => {
      // The shape of the whole WordPress import.
      const m = await member({ renewalType: "auto" });
      expect(await gapSteps(m.actor, "renew")).toContain("card");
    });

    it("a member with a live subscription has nothing outstanding", async () => {
      const m = await member({ renewalType: "auto", hasCard: true, hasSubscription: true });
      expect(await gapSteps(m.actor, "renew")).not.toContain("card");
    });

    it("🛑 a life member is never held for a payment they do not owe", async () => {
      const m = await member({ tier: "life" });
      const { complete, gaps } = await wizard.wizardCompleteness(m.actor, "renew");
      expect(gaps.map((g) => g.step)).not.toContain("card");
      expect(complete, "their round is finishable").toBe(true);
    });

    it("🛑 NOR IS A GAP DRAWN THAT PRESSING THE STEP COULD NOT CLOSE", async () => {
      // The tier has no Stripe Price, so no button anywhere can save a card, and
      // holding them at the finish would be a journey with no exit.
      const m = await member({ tier: "priceless" });
      expect(await gapSteps(m.actor, "renew")).not.toContain("card");
    });
  });

  describe("who is offered a card at cut-over", () => {
    it("🛑 an `auto` member with no subscription walks the cut-over payment step", async () => {
      // `showsPayment` in the cut-over IS `ownCardPrompt().needed`. They are the
      // majority of the register.
      const m = await member({ renewalType: "auto" });
      const shape = await wizard.wizardShapeFor(m.actor, "welcome");
      expect(shape.showsPayment).toBe(true);
      expect((await membership.ownCardPrompt(m.id)).needed).toBe(true);
    });

    it("🛑 a life member does NOT, in either mode — the tier collects nothing", async () => {
      // A life membership is `manual`, and the tier collects nothing.
      const m = await member({ tier: "life" });
      expect((await wizard.wizardShapeFor(m.actor, "welcome")).showsPayment, "cut-over").toBe(false);
      expect((await wizard.wizardShapeFor(m.actor, "renew")).showsPayment, "annual").toBe(false);
      expect((await membership.ownCardPrompt(m.id)).needed).toBe(false);
    });

    it("a member with a subscription is stepped over it in the cut-over", async () => {
      const m = await member({ renewalType: "auto", hasCard: true, hasSubscription: true });
      expect((await wizard.wizardShapeFor(m.actor, "welcome")).showsPayment).toBe(false);
    });
  });

  describe("saying yes to a listing lists you, whatever shape you walk", () => {
    it("🛑 an ONLINE-ONLY member who says yes is listed by the finish check", async () => {
      // The step that asks where they see people in person is not in an
      // online-only member's journey, so the finish check applies the answer.
      const m = await member({ onlineOnly: true, renewalType: "auto", hasSubscription: true, hasCard: true });
      await wizard.setWizardWantsListing(m.id, "renew", true);

      // The shape must genuinely lack the step, or this proves nothing.
      const shape = await wizard.wizardShapeFor(m.actor, "renew");
      expect(shape.seesInPerson, "the fixture must really be online-only").toBe(false);

      const { complete } = await wizard.wizardCompleteness(m.actor, "renew");
      const [row] = await db.select({ optIn: schema.members.directoryOptIn }).from(schema.members).where(drizzleEq(schema.members.id, m.id));
      expect(row?.optIn, "they asked to be listed, so they are listed").toBe(true);
      expect(complete).toBe(true);
    });

    it("🛑 and one who cannot be placed is HELD, not passed", async () => {
      // No postcode and no town: nothing can publish them, so the switch stays
      // off — and the finish step must say so rather than record a confirmation.
      const m = await member({ onlineOnly: true, placeable: false, renewalType: "auto", hasSubscription: true, hasCard: true });
      await wizard.setWizardWantsListing(m.id, "renew", true);

      const { complete, gaps } = await wizard.wizardCompleteness(m.actor, "renew");
      expect(complete).toBe(false);
      // The step it names is one they walk: their address is on the details step.
      expect(gaps.map((g) => g.step)).toContain("details");
      expect(gaps.map((g) => g.step)).not.toContain("listing-where");
    });

    it("saying no leaves the switch alone and finishes", async () => {
      const m = await member({ renewalType: "auto", hasSubscription: true, hasCard: true });
      await wizard.setWizardWantsListing(m.id, "renew", false);
      const { complete } = await wizard.wizardCompleteness(m.actor, "renew");
      const [row] = await db.select({ optIn: schema.members.directoryOptIn }).from(schema.members).where(drizzleEq(schema.members.id, m.id));
      expect(row?.optIn).toBe(false);
      expect(complete).toBe(true);
    });
  });

  describe("the resume point is what was saved, not what was looked at", () => {
    it("🛑 opening the last step does not record it as reached", async () => {
      // Clicking Submit in the rail to see what is on it must not resume them AT
      // Submit next week with everything behind it unfilled.
      const m = await member({ renewalType: "auto", hasSubscription: true, hasCard: true });
      await wizard.resolveWizardStep({ actor: m.actor, mode: "renew", step: "done", url: new URL("http://localhost/renew/step/done") });

      const state = await wizard.getWizardState(m.id, "renew");
      expect(state, "the round still gets a row, so `started` still counts them").not.toBeNull();
      expect(state?.step, "…and no resume point at all").toBeNull();
      // The entry is the first step of their round, read from the shape: this
      // test is about the resume point being absent, not which step is first.
      const steps = await import("../../src/lib/onboarding-steps.js");
      const first = steps.firstOnboardingStep(await wizard.wizardShapeFor(m.actor, "renew"));
      expect(first, "an auto-renewer with a card leads with the payment step").toBe("card");
      expect((await wizard.renewEntry(m.actor)).href).toBe(`/renew/step/${first}`);
    });

    it("saving a step records it, and the point only moves forward", async () => {
      const m = await member({ renewalType: "auto", hasSubscription: true, hasCard: true });
      await wizard.setWizardStep(m.id, "renew", "email");
      expect((await wizard.getWizardState(m.id, "renew"))?.step).toBe("email");

      // Walking BACK to correct an answer, and saving it, does not drag the
      // resume point back with it.
      await wizard.setWizardStep(m.id, "renew", "details");
      expect((await wizard.getWizardState(m.id, "renew"))?.step).toBe("email");
    });
  });

  /**
   * 🛑 THE PAYMENT STEP LEADS THE ROUND for everybody who has one: there is no
   * point filling out the rest unless they are going to renew by paying. The
   * completeness gap above is the backstop; this is the ORDER, asked against
   * real membership rows, where the shapes differ.
   */
  describe("the payment step leads the round for everybody who has one", () => {
    const entry = async (actor: { id: string; role: "member" }): Promise<string> => (await wizard.renewEntry(actor)).href;

    it("🛑 the manual renewer meets it first", async () => {
      const m = await member({ renewalType: "manual" });
      expect(await entry(m.actor)).toBe("/renew/step/card");
    });

    it("🛑 and so does the `auto` member with no subscription — the whole WordPress import", async () => {
      // `renewal_type` says how the membership was set up; what matters is that
      // nothing collects it.
      const m = await member({ renewalType: "auto" });
      expect(await entry(m.actor)).toBe("/renew/step/card");
    });

    it("🛑 and so does the member whose granted free year is ending", async () => {
      // The shape `awaitsCard` EXCLUDES, because nothing is owed this year
      // (`freeYearAwaitsCard`, lib/membership-renewal.ts): asked first, but their
      // Submit is not refused.
      const m = await member({ renewalType: "manual", introYear: true });
      expect(await entry(m.actor)).toBe("/renew/step/card");
      // …and the Submit lets them through: the Society gave them the year.
      expect(await gapSteps(m.actor, "renew")).not.toContain("card");
    });

    /** For this member the step is a confirmation rather than a purchase, and
     *  they are the largest group there will be after cut-over. */
    it("🛑 and so does the auto-renewer with a card on file", async () => {
      const m = await member({ renewalType: "auto", hasCard: true, hasSubscription: true });
      expect(await entry(m.actor)).toBe("/renew/step/card");
    });

    /**
     * 🛑 THE CUT-OVER TOO, WHERE THE SHAPE APPLIES — and "where it applies" is
     * narrower there on purpose. `showsPayment` in the welcome mode IS
     * `ownCardPrompt().needed`, so a member inside a granted free year has no
     * payment step at cut-over at all and cannot be led with one.
     */
    it("leads the cut-over journey too, but after the welcome screen", async () => {
      const m = await member({ renewalType: "manual" });
      const shape = await wizard.wizardShapeFor(m.actor, "welcome");
      const steps = await import("../../src/lib/onboarding-steps.js");
      expect(steps.onboardingStepsFor(shape).map((s) => s.key).slice(0, 3)).toEqual(["welcome", "card", "details"]);
    });

    /**
     * 🛑 THE ONE THING PAYMENT MAY NOT OVERTAKE: the still-training answer
     * decides which tier they renew on, so charging before it would take last
     * year's student rate.
     */
    it("still asks the price-deciding question before the money", async () => {
      const steps = await import("../../src/lib/onboarding-steps.js");
      const shape = { mode: "renew", showsPayment: true, studentCheckDue: true, mayList: false, listed: false } as const;
      expect(steps.onboardingStepsFor(shape).map((s) => s.key)).toEqual(["training", "card", "details", "email", "done"]);
    });
  });

  /**
   * 🛑 THE SURVEY STANDS BETWEEN THE SUBMIT AND THE CONFIRMATION, decided by
   * `resolveWizardStep` (the page's heading, and whether the frame may draw the
   * tick). The browser walks the screens (wizard-completion.spec.ts); this pins
   * the rule, including the branch a spec cannot reach: a member who settled the
   * survey earlier in the cycle.
   */
  describe("the membership survey is a page between Submit and the confirmation", () => {
    const done = (actor: Parameters<typeof wizard.resolveWizardStep>[0]["actor"]) =>
      wizard.resolveWizardStep({ actor, mode: "renew", step: "done", url: new URL("http://localhost/renew/step/done") });
    // Switched on: a reset row is a fresh install's, which has the survey off.
    beforeEach(async () => db.update(schema.appSettings).set({ equalitySurveyEnabled: true }));

    it("takes over the page once it is, with its own heading and no claim of completion", async () => {
      const m = await member({ renewalType: "auto", hasSubscription: true, hasCard: true });
      await wizard.completeWizard(m.id, "renew");

      const view = await done(m.actor);
      expect(view.kind).toBe("render");
      if (view.kind !== "render") return;
      // The round IS recorded (that stops the reminders), and the page still
      // does not say so.
      expect(view.completed, "the press must have recorded the round").toBe(true);
      expect(view.askEquality).toBe(true);
      expect(view.title).toBe("Membership survey");
      expect(view.backHref, "there is nothing behind a recorded round to go back for").toBeNull();
    });

    it("hands the page back to the confirmation once the survey is settled", async () => {
      const m = await member({ renewalType: "auto", hasSubscription: true, hasCard: true });
      await wizard.completeWizard(m.id, "renew");
      const equality = await import("../../src/services/equality-monitoring.js");
      // Skipping settles the cycle exactly as answering does — one predicate
      // reads both, which is why either is enough to prove the sequence.
      await equality.recordEqualityPrompt(m.id, "skipped");

      const view = await done(m.actor);
      expect(view.kind).toBe("render");
      if (view.kind !== "render") return;
      expect(view.askEquality).toBe(false);
      expect(view.title).toBe("Renewal complete");
    });

    /** Asked once a cycle: a member who settled it earlier lands straight on
     *  the confirmation. */
    it("is skipped entirely for a member already asked this cycle", async () => {
      const m = await member({ renewalType: "auto", hasSubscription: true, hasCard: true });
      const equality = await import("../../src/services/equality-monitoring.js");
      await equality.recordEqualityPrompt(m.id, "responded");
      await wizard.completeWizard(m.id, "renew");

      const view = await done(m.actor);
      expect(view.kind).toBe("render");
      if (view.kind !== "render") return;
      expect(view.askEquality).toBe(false);
      expect(view.title).toBe("Renewal complete");
    });
  });
});
