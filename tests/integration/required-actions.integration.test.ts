import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { eq as drizzleEq } from "drizzle-orm";

import { funnelExempt } from "../../src/lib/required-actions.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * WHO THE FUNNEL STOPS, AND WHO IT LETS PAST.
 *
 * 🛑 THE WINDOW HAS TO BE THE REMINDER EMAILS' WINDOW, and that is the thing
 * worth asserting against a database rather than by reading. A funnel that opens
 * on its own schedule puts a member in front of the wizard in a week when
 * nothing has been written to them, or lets one who was emailed on Monday sign
 * in on Tuesday and see nothing about it. Both are the same complaint from the
 * member's side — the Society does not seem to know what it has said.
 *
 * The other half is who is NOT stopped. Every skip here is a member who has
 * already been told something that this journey would contradict, and each is
 * the reminder job's own skip, copied deliberately.
 */
const hasDb = await testDbAvailable();

const DAY = 86_400_000;

describe.skipIf(!hasDb)("the required-action funnel (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let required: typeof import("../../src/services/required-actions.js");
  let wizard: typeof import("../../src/services/member-wizard.js");

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    required = await import("../../src/services/required-actions.js");
    wizard = await import("../../src/services/member-wizard.js");
  });
  afterAll(async () => resetDb());

  let billedTier: string;
  let lifeTier: string;
  beforeEach(async () => {
    await resetDb();
    const [billed] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk", name: "UK member", pricePennies: 5000, billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    billedTier = billed!.id;
    // A life tier is "not billable" the way `tierIsBillable` means it: nothing
    // to charge, so nothing renews and the anniversary is the only date.
    const [life] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "life", name: "Life member", pricePennies: 0, billingInterval: null })
      .returning({ id: schema.membershipTiers.id });
    lifeTier = life!.id;
  });

  let n = 0;
  type Opts = {
    status?: "active" | "pending" | "lapsed" | "cancelled";
    renewalType?: "auto" | "manual";
    /** Days from now to `current_period_end`. Negative is overdue. */
    endsInDays?: number | null;
    introUntilDays?: number | null;
    startedDaysAgo?: number;
    cancelAt?: boolean;
    paymentFailed?: boolean;
    paymentActionRequired?: boolean;
    /** A live Stripe subscription: something will collect the renewal. */
    subscription?: boolean;
    life?: boolean;
  };
  const member = async (opts: Opts = {}): Promise<{ id: string; actor: { id: string; role: "member" } }> => {
    n += 1;
    const [m] = await db
      .insert(schema.members)
      .values({ firstName: `Funnel${n}`, lastName: "Test", email: `funnel${n}@example.org` })
      .returning({ id: schema.members.id });
    const id = m!.id;
    const days = opts.endsInDays ?? 200;
    await db.insert(schema.memberships).values({
      memberId: id,
      tierId: opts.life ? lifeTier : billedTier,
      status: opts.status ?? "active",
      renewalType: opts.renewalType ?? "manual",
      stripeSubscriptionId: opts.subscription ? `sub_funnel_${n}` : null,
      startedAt: new Date(Date.now() - (opts.startedDaysAgo ?? 300) * DAY),
      currentPeriodEnd: opts.life || opts.endsInDays === null ? null : new Date(Date.now() + days * DAY),
      ...(opts.introUntilDays != null ? { introductoryUntil: new Date(Date.now() + opts.introUntilDays * DAY) } : {}),
      ...(opts.cancelAt ? { cancelAt: new Date(Date.now() + days * DAY) } : {}),
      ...(opts.paymentFailed ? { paymentFailedAt: new Date() } : {}),
      ...(opts.paymentActionRequired ? { paymentActionRequiredAt: new Date() } : {}),
    });
    return { id, actor: { id, role: "member" } };
  };

  describe("the annual round's window is the reminder emails' window", () => {
    it("a manual renewer is caught inside the month, and not outside it", async () => {
      // MEMBERSHIP_MANUAL_OFFSETS is [30, 7], so the funnel opens 30 days out —
      // the same day the first email would go.
      const soon = await member({ renewalType: "manual", endsInDays: 20 });
      const later = await member({ renewalType: "manual", endsInDays: 40 });
      expect(await required.renewalIsDue(soon.id), "20 days out, manual").toBe(true);
      expect(await required.renewalIsDue(later.id), "40 days out, manual").toBe(false);
    });

    it("🛑 an auto-renewer gets the SHORTER fortnight, not the manual month", async () => {
      // MEMBERSHIP_AUTO_OFFSETS is [14]: Stripe will take the money whether or
      // not they open the page, so the courtesy notice is late and short. A
      // funnel using one window for everybody would stop this member a fortnight
      // before anything had been said to them.
      const twenty = await member({ renewalType: "auto", subscription: true, endsInDays: 20 });
      const ten = await member({ renewalType: "auto", subscription: true, endsInDays: 10 });
      expect(await required.renewalIsDue(twenty.id), "20 days out, auto — nothing has been emailed yet").toBe(false);
      expect(await required.renewalIsDue(ten.id), "10 days out, auto").toBe(true);
    });

    it("🛑 an `auto` row with nothing charging it opens a month out, as its email does", async () => {
      // The WordPress import's shape. The reminder job puts it on the manual
      // cadence (30 and 7), because the member has to act, so the funnel does too.
      const imported = await member({ renewalType: "auto", endsInDays: 20 });
      expect(await required.renewalIsDue(imported.id), "20 days out, auto with no subscription").toBe(true);
      expect(await required.renewalIsDue((await member({ renewalType: "auto", endsInDays: 40 })).id), "40 days out").toBe(false);
    });

    it("🛑 a granted free year opens two months out, because nothing happens if they do nothing", async () => {
      // MEMBERSHIP_INTRO_OFFSETS is [60, 30, 7]. No card, no habit of paying,
      // and no transaction of any kind in their history: miss it and they lapse
      // in silence having been a member for a year.
      const free = await member({ renewalType: "manual", endsInDays: 45, introUntilDays: 45 });
      const ordinary = await member({ renewalType: "manual", endsInDays: 45 });
      expect(await required.renewalIsDue(free.id), "45 days from the end of a free year").toBe(true);
      expect(await required.renewalIsDue(ordinary.id), "45 days out, ordinary manual").toBe(false);
    });

    it("🛑 a free year with a card added opens a fortnight out, as an auto-renewer's does", async () => {
      // Card capture anchors the subscription on `introductory_until`, so the
      // period closing is still the free one; but Stripe will charge the card,
      // and their email is the auto-renewer's notice at 14 days.
      const carded45 = await member({ renewalType: "auto", subscription: true, endsInDays: 45, introUntilDays: 45 });
      const carded10 = await member({ renewalType: "auto", subscription: true, endsInDays: 10, introUntilDays: 10 });
      expect(await required.renewalIsDue(carded45.id), "45 days from the end of a free year with a card").toBe(false);
      expect(await required.renewalIsDue(carded10.id), "10 days from the end of a free year with a card").toBe(true);
    });

    it("🛑 overdue counts, and it is the case the reminders cannot cover", async () => {
      // `dueOffset` answers null once the date has passed — a reminder counting
      // down to a date that has gone is nonsense. The funnel is the opposite:
      // this member has the most pressing version of the errand.
      const overdue = await member({ renewalType: "manual", endsInDays: -10 });
      expect(await required.renewalIsDue(overdue.id)).toBe(true);
    });

    it("🛑 a life member is dated off their anniversary — the only route they have", async () => {
      // The reminder query requires a `current_period_end` and a life member has
      // none, so no email ever reaches them about this. If the funnel skipped
      // them too, life members would have no way through this process at all.
      const soon = await member({ life: true, startedDaysAgo: 365 - 10 });
      const later = await member({ life: true, startedDaysAgo: 365 - 200 });
      expect(await required.renewalIsDue(soon.id), "anniversary in 10 days").toBe(true);

      // 🛑 200 DAYS OUT IS ALSO DUE: a renewal not yet completed is due. A life
      // member funnelled only inside the manual month would, signed in seventeen
      // days past their anniversary, be sent nowhere: past the anniversary,
      // `lifeCycleEnd` rolls forward to the next one, so they would read as 348
      // days away from an errand they are already inside.
      //
      // A life member is billed for nothing, so no date is approaching and there
      // is no "soon" to be inside of. Their cycle OPENS at the anniversary and
      // stays open until they confirm it.
      expect(await required.renewalIsDue(later.id), "an unconfirmed life member is due at any distance from the anniversary").toBe(true);
    });

    /**
     * 🛑 THE FOUR SHAPES THE REVIEW FIXTURES STAND FOR, EACH INSIDE ITS OWN
     * WINDOW — the claim `required-actions.spec.ts` can only make for three of
     * them.
     *
     * That spec signs in as the seeded members, and confirming a cycle is a
     * one-way door: another spec in the same run that walks the wizard spends
     * a seeded member's due state for the rest of the run. Here the members are
     * built by the test, so every window can be asserted and nothing else can
     * reach them.
     *
     * 🛑 AND EACH IS ASSERTED AGAINST ITS OWN OFFSET, NOT A SHARED NUMBER. One
     * date sized against the manual thirty and given to three fixtures, one of
     * which is an auto-renewer on fourteen, would put the headline member of
     * the whole feature outside her own window, never funnelled.
     */
    it("🛑 every shape the annual round was built for is due inside its own window", async () => {
      const shapes: [string, Awaited<ReturnType<typeof member>>][] = [
        ["an auto-renewer, 10 days out against the fortnight", await member({ renewalType: "auto", subscription: true, endsInDays: 10 })],
        ["a manual renewer, 20 days out against the month", await member({ renewalType: "manual", endsInDays: 20 })],
        ["a granted free year ending, 20 days out against the two months", await member({ renewalType: "manual", endsInDays: 20, introUntilDays: 20 })],
        ["a life member whose anniversary passed 17 days ago", await member({ life: true, startedDaysAgo: 365 + 17 })],
      ];
      const kinds = ["auto", "manual", "free-year", "life"];
      for (const [i, [who, m]] of shapes.entries()) {
        expect(await required.renewalIsDue(m.id), `${who} must be due`).toBe(true);
        expect((await required.renewalNoticeFor(m.id))?.kind, `${who} gets the banner of its own kind`).toBe(kinds[i]);
        // 🛑 A NUDGE, NEVER A REDIRECT: a due renewal is not an
        // interrupt, so the resolver answers nothing for it.
        expect(await required.requiredActionFor(m.actor), `${who} must not be redirected`).toBeNull();
      }
    });

    it("dates the notice off the renewal, and names an overdue one apart", async () => {
      const soon = await member({ renewalType: "manual", endsInDays: 20 });
      const notice = await required.renewalNoticeFor(soon.id);
      expect(notice?.kind).toBe("manual");
      expect(notice?.date, "a day and a month, no year").toMatch(/^\d{1,2} [A-Z][a-z]+$/);
      const overdue = await member({ renewalType: "manual", endsInDays: -10 });
      const late = await required.renewalNoticeFor(overdue.id);
      expect(late?.kind).toBe("overdue");
      // The lapse job's own day: the end date plus MEMBERSHIP_GRACE_DAYS (30).
      const { dayMonth } = await import("../../src/lib/format.js");
      expect(late?.endsOn, "ends twenty days from now").toBe(dayMonth(new Date(Date.now() + 20 * DAY)));
      expect(await required.renewalNoticeFor((await member({ renewalType: "manual", endsInDays: 200 })).id)).toBeNull();
    });

    it("🛑 …and confirming it is what makes a life member stop being due", async () => {
      // The other half, and the reason the change above is not simply "always
      // true": without this, a life member would be held on the wizard for ever
      // and finishing it would achieve nothing.
      const m = await member({ life: true, startedDaysAgo: 365 - 200 });
      expect(await required.renewalIsDue(m.id)).toBe(true);
      await wizard.completeWizard(m.id, "renew");
      expect(await required.renewalIsDue(m.id), "a confirmed cycle is not asked again").toBe(false);
    });
  });

  describe("who the funnel lets past", () => {
    it("a member who has already confirmed this cycle", async () => {
      const m = await member({ renewalType: "manual", endsInDays: 20 });
      expect(await required.renewalIsDue(m.id), "before").toBe(true);
      await wizard.completeWizard(m.id, "renew");
      expect(await required.renewalIsDue(m.id), "after finishing").toBe(false);
    });

    it("🛑 somebody who has chosen to leave — cancelling at period end", async () => {
      const m = await member({ renewalType: "auto", endsInDays: 10, cancelAt: true });
      expect(await required.renewalIsDue(m.id)).toBe(false);
    });

    it("🛑 somebody whose renewal is waiting on their bank", async () => {
      // `invoice.payment_action_required`: they have one errand and it is 3D
      // Secure. Every screen this funnel could produce contradicts it.
      const m = await member({ renewalType: "auto", endsInDays: -2, paymentActionRequired: true });
      expect(await required.renewalIsDue(m.id)).toBe(false);
    });

    it("🛑 an auto-renewer whose card is failing — the failed-payment flow owns them", async () => {
      const m = await member({ renewalType: "auto", endsInDays: 10, paymentFailed: true });
      expect(await required.renewalIsDue(m.id)).toBe(false);
      // The scope is `auto` only, exactly as the reminder's is: a manual
      // renewer's stale failure is not a flow anybody is in.
      const manual = await member({ renewalType: "manual", endsInDays: 10, paymentFailed: true });
      expect(await required.renewalIsDue(manual.id)).toBe(true);
    });

    it("a former member, an unfinished join, and somebody with no membership", async () => {
      const lapsed = await member({ status: "lapsed", endsInDays: -10 });
      const pending = await member({ status: "pending", endsInDays: 10 });
      const [none] = await db
        .insert(schema.members)
        .values({ firstName: "No", lastName: "Membership", email: "no-membership@example.org" })
        .returning({ id: schema.members.id });
      expect(await required.renewalIsDue(lapsed.id), "lapsed").toBe(false);
      expect(await required.renewalIsDue(pending.id), "pending join").toBe(false);
      expect(await required.renewalIsDue(none!.id), "no membership row").toBe(false);
    });
  });

  describe("the resolver", () => {
    it("answers nothing for a member with nothing outstanding", async () => {
      const m = await member({ renewalType: "manual", endsInDays: 200 });
      expect(await required.requiredActionFor(m.actor)).toBeNull();
    });

    it("🛑 still forces the cut-over welcome, and a due renewal never redirects", async () => {
      // The welcome stays forced; the renewal
      // became a banner the same day.
      const m = await member({ renewalType: "manual", endsInDays: 10 });
      await db.insert(schema.memberOnboarding).values({ memberId: m.id, step: "welcome", emailSentAt: new Date() });
      const first = await required.requiredActionFor(m.actor);
      expect(first?.kind).toBe("welcome");

      await wizard.completeWizard(m.id, "welcome");
      expect(await required.requiredActionFor(m.actor), "the due renewal is a banner, not a redirect").toBeNull();
      expect(await required.renewalIsDue(m.id)).toBe(true);
    });

    it("does not funnel a member who was never invited across", async () => {
      // `shouldPromptOnboarding` answers false with no `member_onboarding` row,
      // which is every member who joined after the cut-over. The welcome catches
      // the people who were actually moved, and nobody else.
      const m = await member({ renewalType: "manual", endsInDays: 200 });
      expect(await required.requiredActionFor(m.actor)).toBeNull();
    });

    it("🛑 does not funnel somebody who merely OPENED a welcome step", async () => {
      // The row is written by `resolveWizardStep` on every visit, because it is
      // the resume point. Reading "a row exists and is unfinished" as "this
      // member owes the cut-over journey" would turn one curious click into a
      // permanent obligation, held on every page until they walked it. The
      // cohort is who was MOVED ACROSS, and the row records that separately.
      const m = await member({ renewalType: "manual", endsInDays: 200 });
      await wizard.setWizardStep(m.id, "welcome", "details");
      expect(await required.requiredActionFor(m.actor), "a visit is not an obligation").toBeNull();

      // Stamped by the send (`markInvited`), so now they are in the cohort.
      await db.update(schema.memberOnboarding).set({ emailSentAt: new Date() }).where(drizzleEq(schema.memberOnboarding.memberId, m.id));
      expect((await required.requiredActionFor(m.actor))?.kind, "a member who was actually invited across").toBe("welcome");
    });

    it("honours the welcome flow's own dismissal rather than adding a second one", async () => {
      const m = await member({ renewalType: "manual", endsInDays: 200 });
      await db.insert(schema.memberOnboarding).values({ memberId: m.id, step: "welcome", emailSentAt: new Date(), dismissedAt: new Date() });
      expect(await required.requiredActionFor(m.actor)).toBeNull();
    });

    it("🛑 every URL it produces is a page the funnel leaves alone — the loop proof, on real rows", async () => {
      // The structural half is in tests/unit/required-actions.test.ts. This is
      // the same invariant asserted against what the resolver actually answers
      // for members in each shape, because a loop here locks out the whole
      // membership at once.
      const shapes = [
        await member({ renewalType: "manual", endsInDays: 200 }),
        await member({ renewalType: "manual", endsInDays: 20 }),
        await member({ life: true, startedDaysAgo: 365 - 10 }),
      ];
      for (const s of shapes) {
        await db.insert(schema.memberOnboarding).values({ memberId: s.id, step: "email", emailSentAt: new Date() });
        const action = await required.requiredActionFor(s.actor);
        expect(action, "this shape must have something outstanding, or it proves nothing").not.toBeNull();
        expect(funnelExempt(action!.url), `${action!.url} is where the funnel sends people, so it must not redirect them on`).toBe(true);
      }
    });

    it("resumes where the member stopped rather than restarting them", async () => {
      const m = await member({ renewalType: "manual", endsInDays: 200 });
      await db.insert(schema.memberOnboarding).values({ memberId: m.id, step: "welcome", emailSentAt: new Date() });
      // 🛑 A STEP EVERY MEMBER WALKS. A step this fixture's shape does not
      // contain resumes at the first one they DO walk, so naming a conditional
      // step here would let the test pass for the wrong reason.
      await wizard.setWizardStep(m.id, "welcome", "email");
      const action = await required.requiredActionFor(m.actor);
      expect(action?.url).toBe("/welcome/step/email");
    });
  });
});
