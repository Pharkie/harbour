import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// Renewal reminders end to end at the service layer: who is due for which
// window, the auto/manual fork, the suppression rules (cancelling / card
// failing), the UKCP-registration cycle gate, and log-based idempotency.
describe.skipIf(!hasDb)("renewal reminders (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/renewal-reminders.js");
  let schema: typeof import("../../src/db/schema/index.js");

  const DAY = 86_400_000;
  let tierId: string;

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/renewal-reminders.js");
    schema = await import("../../src/db/schema/index.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [tier] = await db
      .insert(schema.membershipTiers)
      .values({ slug: "uk-member", name: "UK member", pricePennies: 5000, currency: "gbp", billingInterval: "year" })
      .returning({ id: schema.membershipTiers.id });
    tierId = tier!.id;
  });

  async function member(email: string, ukcp = false, ukcpRound: "june" | "october" = "june"): Promise<string> {
    const [m] = await db.insert(schema.members).values({ email, firstName: "Test", lastName: "Member", ukcpRegistered: ukcp, ukcpRound }).returning({ id: schema.members.id });
    return m!.id;
  }
  /** A tier nobody is ever billed for. Both columns `tierIsBillable` reads are
   *  set the way the real Life tier sets them (src/db/seed.ts: `pricePennies: 0`,
   *  `billingInterval: null`) — a fixture that satisfied only one of them would
   *  pass against a collector that checked only the other. */
  async function lifeTier(slug: string): Promise<string> {
    const [t] = await db
      .insert(schema.membershipTiers)
      .values({ slug, name: "Life member", pricePennies: 0, currency: "gbp", billingInterval: null })
      .returning({ id: schema.membershipTiers.id });
    return t!.id;
  }

  /** 🛑 `currentPeriodEnd` IS LEFT NULL, and that is the fixture's whole point.
   *  It is what a granted membership actually looks like, and it is why the
   *  three collectors above cannot see this member at all. */
  async function lifeMembership(memberId: string, tier: string, opts: { startedAt: Date; cancelAt?: Date; paymentActionRequiredAt?: Date }) {
    await db.insert(schema.memberships).values({
      memberId,
      tierId: tier,
      status: "active",
      renewalType: "manual",
      currentPeriodEnd: null,
      startedAt: opts.startedAt,
      cancelAt: opts.cancelAt ?? null,
      paymentActionRequiredAt: opts.paymentActionRequiredAt ?? null,
    });
  }

  /**
   * 🛑 `renewalType: "auto"` IS NOT ON ITS OWN AN AUTO-RENEWER, and every
   * fixture in this file that means one now says so with `subscription`.
   *
   * The collector asks `awaitsCard` what will actually COLLECT rather than
   * reading `memberships.renewal_type`, so an `auto` row with no
   * `stripe_subscription_id` is a member nothing is charging, put on the manual
   * cadence and wording. That is the WordPress import's shape, so it is the
   * common case rather than an edge.
   *
   * Which makes an `auto` fixture with no subscription an ASSERTION about that
   * behaviour, not a shorthand for "auto". The ones below that are about the
   * auto cadence carry the id, and the id is never called: no test here touches
   * Stripe.
   */
  async function membership(
    memberId: string,
    opts: {
      end: Date;
      renewalType: "auto" | "manual";
      subscription?: string;
      cancelAt?: Date;
      paymentFailedAt?: Date;
      paymentActionRequiredAt?: Date;
      introductoryUntil?: Date;
      /** The saved card's last four. */
      card?: string;
    },
  ) {
    await db.insert(schema.memberships).values({
      memberId,
      tierId,
      status: "active",
      renewalType: opts.renewalType,
      stripeSubscriptionId: opts.subscription ?? null,
      currentPeriodEnd: opts.end,
      cancelAt: opts.cancelAt ?? null,
      paymentFailedAt: opts.paymentFailedAt ?? null,
      paymentActionRequiredAt: opts.paymentActionRequiredAt ?? null,
      introductoryUntil: opts.introductoryUntil ?? null,
      cardBrand: opts.card ? "visa" : null,
      cardLast4: opts.card ?? null,
    });
  }

  it("picks the right membership window per renewal type, and forks auto vs manual", async () => {
    const now = new Date("2026-07-01T00:00:00Z");
    const aManual30 = await member("m30@example.org");
    await membership(aManual30, { end: new Date(now.getTime() + 20 * DAY), renewalType: "manual" }); // band (7,30]→30
    const bManual7 = await member("m7@example.org");
    await membership(bManual7, { end: new Date(now.getTime() + 5 * DAY), renewalType: "manual" }); // band (0,7]→7
    const cAuto14 = await member("auto@example.org");
    await membership(cAuto14, { end: new Date(now.getTime() + 10 * DAY), renewalType: "auto", subscription: "sub_auto14" }); // [14]

    const due = await svc.collectDueMembershipReminders(now);
    const byMember = new Map(due.map((d) => [d.memberId, d]));
    expect(byMember.get(aManual30)?.kind).toBe("renewal:membership:manual:T-30:2026");
    expect(byMember.get(bManual7)?.kind).toBe("renewal:membership:manual:T-7:2026");
    expect(byMember.get(cAuto14)?.kind).toBe("renewal:membership:auto:T-14:2026");
    expect(due).toHaveLength(3);
  });

  /**
   * Both fixtures are the same tier, the same date and the same `renewal_type`;
   * the only difference is whether anything is charging the membership, which
   * is what `awaitsCard` asks. Two clock readings rather than two assertions
   * about `kind`, because the cadences differ in WHEN as well as in what they
   * say: at 20 days the member who has to act has been written to and the
   * auto-renewer has not.
   */
  it("puts an auto membership with nothing collecting on the manual cadence and the manual email", async () => {
    const now = new Date("2026-07-01T00:00:00Z");
    const end = new Date(now.getTime() + 20 * DAY);

    // The WordPress import's shape: `auto` on the row, nothing charging it.
    const stranded = await member("auto-no-sub@example.org");
    await membership(stranded, { end, renewalType: "auto" });
    // The same membership with a live subscription. Stripe will take the money.
    const collected = await member("auto-with-sub@example.org");
    await membership(collected, { end, renewalType: "auto", subscription: "sub_live" });

    // 20 days out: inside the manual (7,30] band and outside the auto (0,14] one.
    const atThirty = new Map((await svc.collectDueMembershipReminders(now)).map((d) => [d.memberId, d]));
    expect(atThirty.get(stranded)?.kind, "a member who must act is asked a month out").toBe("renewal:membership:manual:T-30:2026");
    expect(atThirty.has(collected), "an auto-renewer with a live subscription is not written to until a fortnight out").toBe(false);

    // 5 days out: both are due, and they are due DIFFERENT things.
    const near = new Date(now.getTime() + 15 * DAY);
    const atSeven = new Map((await svc.collectDueMembershipReminders(near)).map((d) => [d.memberId, d]));

    expect(atSeven.get(stranded)?.kind, "and again a week out, which the auto cadence has no second notice for").toBe("renewal:membership:manual:T-7:2026");
    expect(atSeven.get(collected)?.kind).toBe("renewal:membership:auto:T-14:2026");

    // 🛑 THE WORDING FOLLOWS THE CADENCE, which is the half that would have
    // reached the member as a lie. `membership-renewal-advance` says the
    // membership "renews automatically on the date above, using your saved card"
    // — of somebody with neither a card nor a subscription. The manual template
    // asks them to renew, which is what is actually true of them.
    expect(svc.membershipReminderMail(atSeven.get(stranded)!).key).toBe("membership-renewal-due");
    expect(svc.membershipReminderMail(atSeven.get(collected)!).key, "the real auto-renewer's courtesy notice is untouched").toBe("membership-renewal-advance");

    // The stored column is a statement about how the membership was set up and
    // this changes none of it. Only the choice of email is derived.
    const [row] = await db.select({ t: schema.memberships.renewalType }).from(schema.memberships).where(eq(schema.memberships.memberId, stranded));
    expect(row!.t, "the reminder chooses an email; it does not rewrite the membership").toBe("auto");
  });

  it("suppresses cancellers and card-failing auto-renewers", async () => {
    const now = new Date("2026-07-01T00:00:00Z");
    const cancelling = await member("cancel@example.org");
    await membership(cancelling, { end: new Date(now.getTime() + 5 * DAY), renewalType: "manual", cancelAt: new Date(now.getTime() + 5 * DAY) });
    const failing = await member("failing@example.org");
    await membership(failing, { end: new Date(now.getTime() + 10 * DAY), renewalType: "auto", subscription: "sub_failing", paymentFailedAt: now });

    const due = await svc.collectDueMembershipReminders(now);
    expect(due).toHaveLength(0);
  });

  // A card payer moved onto Life keeps the date they had paid to, and nothing
  // is renewed on it: the annual check is their email, not "£0.00 due".
  it("sends no renewal reminder on a tier that bills nothing, whatever date the row carries", async () => {
    const now = new Date("2026-07-01T00:00:00Z");
    const movedToLife = await member("moved-to-life@example.org");
    await db.insert(schema.memberships).values({ memberId: movedToLife, tierId: await lifeTier("life"), status: "active", renewalType: "manual", currentPeriodEnd: new Date(now.getTime() + 20 * DAY) });

    expect(await svc.collectDueMembershipReminders(now)).toEqual([]);
    expect(await svc.collectDueMembershipReminders(new Date(now.getTime() + 15 * DAY))).toEqual([]);
  });

  it("suppresses a member whose renewal is waiting on their bank, whatever the renewal type", async () => {
    // 🛑 THE MEMBER HAS ONE ERRAND AND EVERY REMINDER HERE CONTRADICTS IT. Their
    // renewal stalled on 3D Secure (`invoice.payment_action_required`), so
    // Harbour has already emailed them "Your renewal needs a quick confirmation"
    // with a link to Stripe's page — and the advance notice would follow it with
    // "renews automatically on the date above, using your saved card, so it
    // carries on without a break".
    const now = new Date("2026-07-01T00:00:00Z");
    const auto = await member("bank-auto@example.org");
    await membership(auto, { end: new Date(now.getTime() + 10 * DAY), renewalType: "auto", subscription: "sub_bank_auto", paymentActionRequiredAt: now });

    // And a member on the free year's cadence, which is not `auto`: the guard
    // is not scoped to a renewal type the way the card-failing one above is, so
    // no notice of any kind goes while the bank holds a payment.
    const yearEnd = new Date(now.getTime() + 30 * DAY);
    const freeYear = await member("bank-freeyear@example.org");
    await membership(freeYear, { end: yearEnd, renewalType: "manual", introductoryUntil: yearEnd, paymentActionRequiredAt: now });

    expect(await svc.collectDueMembershipReminders(now)).toHaveLength(0);
  });

  it("still reminds the same free-year member when nothing is waiting on their bank", async () => {
    // The negative above is weak on its own — a collector that returned nothing
    // at all would pass it. This is the same fixture minus the one column, and
    // it must produce the notice the test above suppresses.
    const now = new Date("2026-07-01T00:00:00Z");
    const yearEnd = new Date(now.getTime() + 30 * DAY);
    const freeYear = await member("freeyear-ok@example.org");
    await membership(freeYear, { end: yearEnd, renewalType: "manual", introductoryUntil: yearEnd });

    const due = await svc.collectDueMembershipReminders(now);
    expect(due).toHaveLength(1);
    expect(svc.membershipReminderMail(due[0]!).key).toBe("membership-first-year-ending");
  });

  /**
   * A FREE YEAR WITH A CARD ADDED, AND ONE WITHOUT, ON EVERY BOUNDARY DAY.
   *
   * Card capture inside a free year writes the card, a subscription anchored on
   * `introductory_until` and `renewal_type = 'auto'`, and leaves
   * `current_period_end` on the stamp until the first invoice is paid. So the
   * period closing is still the free one, and Stripe will charge the card on its
   * last day. The member with the card gets the auto-renewer's notice a
   * fortnight out; the member without gets the year-one email at 60, 30 and 7.
   */
  describe("a free first year, with a card added and without", () => {
    const now = new Date("2026-07-01T00:00:00Z");
    const yearEnd = new Date(now.getTime() + 61 * DAY);
    /** The clock `days` whole days before the free year ends. */
    const before = (days: number) => new Date(yearEnd.getTime() - days * DAY);

    let carded: string;
    let cardless: string;
    beforeEach(async () => {
      carded = await member("freeyear-carded@example.org");
      await membership(carded, { end: yearEnd, renewalType: "auto", introductoryUntil: yearEnd, subscription: "sub_freeyear", card: "4242" });
      cardless = await member("freeyear-cardless@example.org");
      await membership(cardless, { end: yearEnd, renewalType: "manual", introductoryUntil: yearEnd });
    });

    const dueAt = async (at: Date) => new Map((await svc.collectDueMembershipReminders(at)).map((d) => [d.memberId, d]));

    it("sends the member with a card the auto-renewer's notice, from 14 days out to the last day, and nothing earlier", async () => {
      for (const days of [61, 60, 31, 30, 15]) {
        expect((await dueAt(before(days))).has(carded), `${days} days out: nothing for a member Stripe will charge`).toBe(false);
      }
      for (const days of [14, 8, 7, 1]) {
        const r = (await dueAt(before(days))).get(carded);
        expect(r?.kind, `${days} days out`).toBe("renewal:membership:auto:T-14:2026");
        const mail = svc.membershipReminderMail(r!);
        expect(mail.key, `${days} days out: never the email asking for the card they gave`).toBe("membership-renewal-advance");
        expect(new URL(mail.ctaUrl).pathname).toBe("/account");
      }
      expect((await dueAt(yearEnd)).has(carded), "on the day itself: the charge, not a notice").toBe(false);
    });

    it("sends the member without a card the year-one email at 60, 30 and 7 days", async () => {
      expect((await dueAt(before(61))).has(cardless), "61 days out: too early").toBe(false);
      const bands: [number, number][] = [
        [60, 60],
        [31, 60],
        [30, 30],
        [8, 30],
        [7, 7],
        [1, 7],
      ];
      for (const [days, offset] of bands) {
        const r = (await dueAt(before(days))).get(cardless);
        expect(r?.kind, `${days} days out`).toBe(`renewal:membership:manual:T-${offset}:2026`);
        const mail = svc.membershipReminderMail(r!);
        expect(mail.key, `${days} days out`).toBe("membership-first-year-ending");
        expect(new URL(mail.ctaUrl).pathname).toBe("/account");
      }
      expect((await dueAt(yearEnd)).has(cardless), "on the day itself").toBe(false);
    });

    it("sends the member who adds a card after the 60-day notice the auto-renewer's notice too, once", async () => {
      // The 60-day notice went while there was no card.
      const [first] = await svc.collectDueMembershipReminders(before(45));
      expect(first?.memberId).toBe(cardless);
      await db.insert(schema.memberCommunications).values({ memberId: cardless, subject: "x", kind: first!.kind, channel: "email", sentBy: "system" });

      // Then a card, as card capture writes it.
      await db
        .update(schema.memberships)
        .set({ stripeSubscriptionId: "sub_added_late", renewalType: "auto", cardBrand: "visa", cardLast4: "4242" })
        .where(eq(schema.memberships.memberId, cardless));

      expect((await dueAt(before(30))).has(cardless), "no 30-day ask for a card they have now given").toBe(false);
      const r = (await dueAt(before(10))).get(cardless);
      expect(r?.kind).toBe("renewal:membership:auto:T-14:2026");
      expect(svc.membershipReminderMail(r!).key).toBe("membership-renewal-advance");
    });

    it("still asks a member whose card is saved but whose subscription Stripe refused", async () => {
      // Card capture writes the card before it asks for the subscription, so a
      // refusal leaves a card with nothing collecting on it. The subscription
      // decides, as `awaitsCard` has it.
      await db.update(schema.memberships).set({ cardBrand: "visa", cardLast4: "4242" }).where(eq(schema.memberships.memberId, cardless));
      const r = (await dueAt(before(30))).get(cardless);
      expect(r?.kind).toBe("renewal:membership:manual:T-30:2026");
      expect(svc.membershipReminderMail(r!).key).toBe("membership-first-year-ending");
    });
  });

  it("is idempotent — a logged reminder is not re-collected", async () => {
    const now = new Date("2026-07-01T00:00:00Z");
    const m = await member("once@example.org");
    await membership(m, { end: new Date(now.getTime() + 5 * DAY), renewalType: "manual" });
    const [first] = await svc.collectDueMembershipReminders(now);
    expect(first?.kind).toBe("renewal:membership:manual:T-7:2026");
    // Simulate the send being logged, then re-collect.
    await db.insert(schema.memberCommunications).values({ memberId: m, subject: "x", kind: first!.kind, channel: "email", sentBy: "system" });
    expect(await svc.collectDueMembershipReminders(now)).toHaveLength(0);
  });

  it("🛑 a reminder that went to the redirect address stops counting once the redirect is cleared", async () => {
    // The beta runs on real members with mail redirected. A reminder or lapse
    // notice "sent" there reached the UAT inbox, not the member, so after
    // cut-over clears the redirect the member must still get the real one.
    const now = new Date("2026-07-01T00:00:00Z");
    const m = await member("uat@example.org");
    await membership(m, { end: new Date(now.getTime() + 5 * DAY), renewalType: "manual" });
    const [first] = await svc.collectDueMembershipReminders(now);
    await db.insert(schema.memberCommunications).values({ memberId: m, subject: "x", kind: first!.kind, channel: "email", sentBy: "system", redirectedTo: "tester@example.org" });
    const lapseKind = "membership-lapsed:00000000-0000-0000-0000-000000000001:2026-06-01";
    await db.insert(schema.memberCommunications).values({ memberId: m, subject: "y", kind: lapseKind, channel: "email", sentBy: "system", redirectedTo: "tester@example.org" });

    const prior = process.env.EMAIL_REDIRECT_TO;
    try {
      // Still redirected: a second send would land in the same inbox, so it counts.
      process.env.EMAIL_REDIRECT_TO = "tester@example.org";
      expect(await svc.collectDueMembershipReminders(now)).toHaveLength(0);
      expect(await svc.alreadySent(m, lapseKind)).toBe(true);

      // Redirect cleared: the member never had either.
      delete process.env.EMAIL_REDIRECT_TO;
      expect((await svc.collectDueMembershipReminders(now)).map((d) => d.memberId)).toEqual([m]);
      expect(await svc.alreadySent(m, lapseKind)).toBe(false);
    } finally {
      if (prior === undefined) delete process.env.EMAIL_REDIRECT_TO;
      else process.env.EMAIL_REDIRECT_TO = prior;
    }
  });

  it("reminds UKCP registrants who haven't renewed, once the cycle is open and in-window", async () => {
    const now = new Date("2026-06-20T00:00:00Z"); // cycle 2026 open (from 1 Jun); deadline 30 Jun → 10 days → offset 14
    const gDue = await member("ukcp-due@example.org", true);
    const hSubmitted = await member("ukcp-done@example.org", true);
    await db.insert(schema.accreditationSubmissions).values({ feeAmountPennies: 5500, memberId: hSubmitted, year: 2026, status: "submitted" });
    const jDraft = await member("ukcp-draft@example.org", true);
    await db.insert(schema.accreditationSubmissions).values({ feeAmountPennies: 5500, memberId: jDraft, year: 2026, status: "draft" }); // draft still nudged
    await member("not-ukcp@example.org", false); // excluded — not registered

    const due = await svc.collectDueRegistrationReminders(now);
    const ids = due.map((d) => d.memberId).sort();
    expect(ids).toEqual([gDue, jDraft].sort());
    expect(due[0]!.kind).toBe("renewal:registration:T-14:2026");
  });

  it("reminds each registrant on their own round's dates: the October round from 1 October, to 31 October", async () => {
    const june = await member("ukcp-june@example.org", true);
    const october = await member("ukcp-october@example.org", true, "october");
    const octDone = await member("ukcp-october-done@example.org", true, "october");
    await db.insert(schema.accreditationSubmissions).values({ feeAmountPennies: 5500, memberId: octDone, year: 2026, round: "october", status: "submitted" });

    // 20 June: the June round's window. The October round's 2026 year is still running.
    const inJune = await svc.collectDueRegistrationReminders(new Date("2026-06-20T08:00:00Z"));
    expect(inJune.map((d) => d.memberId)).toEqual([june]);

    // 12 October: the October round's window, 19 days before 31 October. The
    // June round's deadline has passed.
    const inOctober = await svc.collectDueRegistrationReminders(new Date("2026-10-12T08:00:00Z"));
    expect(inOctober.map((d) => [d.memberId, d.kind, d.round])).toEqual([[october, "renewal:registration:T-30:2026", "october"]]);

    // 30 September: the October round's year has not closed, so nothing yet.
    expect(await svc.collectDueRegistrationReminders(new Date("2026-09-30T08:00:00Z"))).toEqual([]);
    // 31 October: the deadline itself, past every band.
    expect(await svc.collectDueRegistrationReminders(new Date("2026-10-31T08:00:00Z"))).toEqual([]);
  });

  it("no registration reminders before the cycle opens", async () => {
    const now = new Date("2026-05-15T00:00:00Z"); // cycle 2025 finished, 2026 not yet open; deadline 30 Jun 2025 long past
    await member("early@example.org", true);
    expect(await svc.collectDueRegistrationReminders(now)).toHaveLength(0);
  });

  it("runRenewalReminders is a dormant no-op while email is unconfigured", async () => {
    const now = new Date("2026-07-01T00:00:00Z");
    const m = await member("dormant@example.org");
    await membership(m, { end: new Date(now.getTime() + 5 * DAY), renewalType: "manual" });
    const result = await svc.runRenewalReminders(now);
    const nothing = { due: 0, sent: 0, failed: 0 };
    expect(result).toEqual({ emailLive: false, membership: nothing, cardExpiry: nothing, registration: nothing, annualCheck: nothing, fiveYearHeadsUp: nothing });
    // Nothing logged while dormant — so the real send still happens once email is live.
    const logs = await db.select().from(schema.memberCommunications);
    expect(logs).toHaveLength(0);
  });

  // ── The annual check for a membership nobody bills ────────────────────────
  //
  // A life member has no renewal, so every cadence above skips them and the
  // sign-in funnel is the only thing that ever asks them anything. The funnel
  // cannot reach somebody who does not sign in, and a life member has no
  // invoice, no card and no renewal to bring them back — so this is the one
  // email they get, 30 days before their cycle closes.
  //
  // 🛑 THE TARGET IS THE ANNIVERSARY, WHICH CLOSES THEIR CYCLE. It is not a
  // deadline: nothing lapses and no money moves either way. `lifeCycleEnd` rolls
  // to the NEXT anniversary, so the 30 days before it are the last of the year
  // in which the member owes a check — which is why a member whose anniversary
  // has just passed is NOT due here. Their cycle has just opened, they have the
  // year to do it, and the funnel has every sign-in in between.
  describe("annual check", () => {
    // 1 July 2026, with an anniversary of 31 July: exactly 30 days out, the top
    // of the only band ANNUAL_CHECK_OFFSETS has.
    const NOW = new Date("2026-07-01T00:00:00Z");
    const ANNIVERSARY = new Date(Date.UTC(2014, 6, 31));
    let lifeTierId: string;
    beforeEach(async () => {
      lifeTierId = await lifeTier("life");
    });

    it("is due 30 days before the anniversary, keyed on the cycle the wizard stores", async () => {
      const m = await member("life-due@example.org");
      await lifeMembership(m, lifeTierId, { startedAt: ANNIVERSARY });

      const due = await svc.collectDueAnnualChecks(NOW);
      expect(due).toHaveLength(1);
      expect(due[0]!.memberId).toBe(m);
      // The date half of the key is `toCycleKey(cycleEnd)` — the same string
      // `member_renewal_checks.cycle_end` holds, so the email and the row the
      // member's answer lands in name one cycle.
      expect(due[0]!.kind).toBe("renewal:annual-check:T-30:2026-07-31");
      const mail = svc.annualCheckMail(due[0]!);
      expect(mail.key).toBe("membership-annual-check");
      expect(mail.ctaUrl).toMatch(/\/renew$/);
      // The tier's own name, so a future granted tier reads correctly without an
      // edit here. Not a slug, and not the word "Life" hard-coded in the mail.
      expect(mail.vars.tier).toBe("Life member");
      expect(mail.vars.date).toBe("31 July 2026");
    });

    it("skips a member who has already confirmed this cycle, and reminds one whose answer was last cycle's", async () => {
      // 🛑 THE PAIR IS THE TEST. A collector that looked for "any completed row"
      // rather than one inside the open cycle passes the first half and fails
      // the second, and the failure mode is a life member asked once and never
      // again. `confirmedThisCycle` looks back 365 days from the cycle end —
      // here, to 31 July 2025.
      const confirmed = await member("life-confirmed@example.org");
      await lifeMembership(confirmed, lifeTierId, { startedAt: ANNIVERSARY });
      await db.insert(schema.memberRenewalChecks).values({
        memberId: confirmed,
        cycleEnd: "2025-07-31", // last year's cycle, walked just after last year's anniversary
        completedAt: new Date("2025-08-05T00:00:00Z"),
      });

      const stale = await member("life-stale@example.org");
      await lifeMembership(stale, lifeTierId, { startedAt: ANNIVERSARY });
      await db.insert(schema.memberRenewalChecks).values({
        memberId: stale,
        cycleEnd: "2024-07-31",
        completedAt: new Date("2025-07-01T00:00:00Z"), // 30 days too old — the cycle before the open one
      });

      const due = await svc.collectDueAnnualChecks(NOW);
      expect(due.map((d) => d.memberId)).toEqual([stale]);
    });

    it("is idempotent — a logged check is not re-collected", async () => {
      const m = await member("life-once@example.org");
      await lifeMembership(m, lifeTierId, { startedAt: ANNIVERSARY });
      const [first] = await svc.collectDueAnnualChecks(NOW);
      expect(first?.kind).toBe("renewal:annual-check:T-30:2026-07-31");
      await db.insert(schema.memberCommunications).values({ memberId: m, subject: "x", kind: first!.kind, channel: "email", sentBy: "system" });
      expect(await svc.collectDueAnnualChecks(NOW)).toHaveLength(0);
    });

    it("never collects a billed member, whatever their renewal date", async () => {
      // The other side of `tierIsBillable`. A UK member 30 days from renewal is
      // in the membership collector's T-30 band, and must not also be handed the
      // life-member check.
      const billed = await member("life-not-billed@example.org");
      await membership(billed, { end: new Date(NOW.getTime() + 30 * DAY), renewalType: "manual" });
      expect(await svc.collectDueAnnualChecks(NOW)).toHaveLength(0);
      expect(await svc.collectDueMembershipReminders(NOW)).toHaveLength(1);
    });

    it("🛑 reaches a life member once a year, in one window per cycle", async () => {
      // This walks 400 days and counts the DISTINCT cycles the member is
      // offered. Two windows, two cycle keys exactly a year apart, and 30
      // days in each — so the reminder recurs annually rather than firing once
      // and never again, or every day for ever.
      const m = await member("life-annual@example.org");
      await lifeMembership(m, lifeTierId, { startedAt: ANNIVERSARY });

      const dueDaysByKind = new Map<string, number>();
      for (let day = 0; day <= 400; day++) {
        const now = new Date(NOW.getTime() + day * DAY);
        for (const d of await svc.collectDueAnnualChecks(now)) dueDaysByKind.set(d.kind, (dueDaysByKind.get(d.kind) ?? 0) + 1);
      }

      expect([...dueDaysByKind.keys()].sort()).toEqual(["renewal:annual-check:T-30:2026-07-31", "renewal:annual-check:T-30:2027-07-31"]);
      // 30 days in each band, so a send that is logged on the first day of a
      // window is not re-offered a year early or a year late.
      expect([...dueDaysByKind.values()]).toEqual([30, 30]);
    });
  });

  // ── The student "still in training?" ask ──────────────────────────────────
  //
  // Which email a student gets is the whole feature: the ask rides the renewal
  // reminder rather than arriving separately. Asserted on the mapping, because a
  // wrong key sends a well-formed email that never asks the question.
  describe("student renewal reminders", () => {
    // One student tier per test — the slug is unique, so creating it per membership
    // fails the moment a test needs two students.
    let studentTierId: string;
    beforeEach(async () => {
      const [t] = await db
        .insert(schema.membershipTiers)
        // `asksStillTraining`, the tier's own column, selects the student template.
        .values({ slug: "student", name: "Student member", pricePennies: 3500, currency: "gbp", billingInterval: "year", asksStillTraining: true })
        .returning({ id: schema.membershipTiers.id });
      studentTierId = t!.id;
    });
    async function studentMembership(memberId: string, opts: { end: Date; renewalType: "auto" | "manual"; subscription?: string; answeredAt?: Date }) {
      await db.insert(schema.memberships).values({
        memberId,
        tierId: studentTierId,
        status: "active",
        renewalType: opts.renewalType,
        // Same rule as `membership` above: an `auto` student who means an
        // auto-renewer carries the subscription that makes them one.
        stripeSubscriptionId: opts.subscription ?? null,
        currentPeriodEnd: opts.end,
        studentCheckAnsweredAt: opts.answeredAt ?? null,
      });
    }

    it("sends the asking version to a student who hasn't answered, auto and manual", async () => {
      const now = new Date("2026-07-01T00:00:00Z");
      const auto = await member("student-auto@example.org");
      await studentMembership(auto, { end: new Date(now.getTime() + 10 * DAY), renewalType: "auto", subscription: "sub_student_auto" });
      const manual = await member("student-manual@example.org");
      await studentMembership(manual, { end: new Date(now.getTime() + 5 * DAY), renewalType: "manual" });

      const mails = new Map((await svc.collectDueMembershipReminders(now)).map((r) => [r.email, svc.membershipReminderMail(r)]));
      expect(mails.get("student-auto@example.org")?.key).toBe("membership-renewal-advance-student");
      expect(mails.get("student-manual@example.org")?.key).toBe("membership-renewal-due-student");
      // Both point at /account/student-status, the member's destination. A
      // member inside the renewal window is intercepted by `requiredActionFor`
      // (src/services/required-actions.ts) and asked the same question in the
      // renewal wizard on the way, with `next` carrying them back. Not /renew: a
      // member whose renewal stops being due must still land on the question.
      for (const m of mails.values()) expect(m.ctaUrl).toMatch(/\/account\/student-status$/);
    });

    it("points at a page that actually exists", async () => {
      // The reality-check rule: one side of this comes off the disk, not out of my
      // head. Both the email and its test could agree on /account/student-check and
      // be confidently, silently wrong — the member clicks through to a 404 in the
      // one email whose entire purpose is the click.
      const now = new Date("2026-07-01T00:00:00Z");
      const m = await member("cta@example.org");
      await studentMembership(m, { end: new Date(now.getTime() + 5 * DAY), renewalType: "manual" });

      const [r] = await svc.collectDueMembershipReminders(now);
      const path = new URL(svc.membershipReminderMail(r!).ctaUrl).pathname;
      const { existsSync } = await import("node:fs");
      expect(existsSync(new URL(`../../src/pages${path}.astro`, import.meta.url)), `no page backs ${path}`).toBe(true);
    });

    it("sends the plain version to a student who has already answered this cycle", async () => {
      const now = new Date("2026-07-01T00:00:00Z");
      const end = new Date(now.getTime() + 5 * DAY);
      const answered = await member("answered@example.org");
      await studentMembership(answered, { end, renewalType: "manual", answeredAt: new Date(now.getTime() - DAY) });

      const [r] = await svc.collectDueMembershipReminders(now);
      const mail = svc.membershipReminderMail(r!);
      expect(mail.key).toBe("membership-renewal-due");
      expect(mail.ctaUrl).toMatch(/\/account$/);
    });

    it("leaves non-students on the plain renewal emails", async () => {
      const now = new Date("2026-07-01T00:00:00Z");
      const uk = await member("uk@example.org");
      await membership(uk, { end: new Date(now.getTime() + 10 * DAY), renewalType: "auto", subscription: "sub_uk" }); // seeded uk-member tier

      const [r] = await svc.collectDueMembershipReminders(now);
      expect(svc.membershipReminderMail(r!).key).toBe("membership-renewal-advance");
    });
  });

  // 🛑 THE ADVANCE NOTICE IS THE ONLY ONE A CARD-RENEWING MEMBER GETS BEFORE
  // THE MONEY MOVES. Stripe's "Send emails about upcoming renewals" is
  // off (docs/stripe-go-live.md §4), so what this email says is the whole of
  // what the member is told — and a heads-up that does not name the amount or
  // the date is a heads-up about nothing.
  it("tells an auto-renewing member the amount and the date, 14 days out", async () => {
    const now = new Date("2026-07-01T00:00:00Z");
    const end = new Date("2026-07-11T00:00:00Z"); // 10 days → inside the single [14] band
    const m = await member("advance@example.org");
    await membership(m, { end, renewalType: "auto", subscription: "sub_advance" });
    await db.update(schema.memberships).set({ cardBrand: "visa", cardLast4: "4242" }).where(eq(schema.memberships.memberId, m));

    const [r] = await svc.collectDueMembershipReminders(now);
    expect(r!.kind, "the auto cadence is a single notice a fortnight out").toBe("renewal:membership:auto:T-14:2026");
    const mail = svc.membershipReminderMail(r!);
    expect(mail.key).toBe("membership-renewal-advance");
    expect(mail.vars.price).toBe("£50"); // `pounds` drops a whole-pound .00
    expect(mail.vars.date).toBe("11 July 2026");
    expect(mail.vars.tier).toBe("UK member");
    // Its button opens the account, which holds "Edit your details" and the
    // auto-renewal switch.
    expect(mail.ctaUrl).toMatch(/\/account$/);
  });

  // ── The saved card is about to run out ───────────────────────────────────
  //
  // 🛑 STRIPE'S OWN EXPIRY EMAIL IS OFF. Its switch is off, so if this does not
  // fire nobody warns the member at all — and if it fires when it should not,
  // it is the Society chasing somebody about a card they have already replaced.
  // Both directions are asserted.
  describe("expiring card", () => {
    /** An auto-renewing membership with a live subscription and a card on file. */
    async function withCard(
      memberId: string,
      opts: { expMonth: number; expYear: number; end?: Date; renewalType?: "auto" | "manual"; subscription?: string | null; cancelAt?: Date; paymentFailedAt?: Date; paymentActionRequiredAt?: Date },
    ) {
      await db.insert(schema.memberships).values({
        memberId,
        tierId,
        status: "active",
        renewalType: opts.renewalType ?? "auto",
        stripeSubscriptionId: opts.subscription === undefined ? `sub_${memberId}` : opts.subscription,
        currentPeriodEnd: opts.end ?? new Date("2028-03-01T00:00:00Z"),
        cancelAt: opts.cancelAt ?? null,
        paymentFailedAt: opts.paymentFailedAt ?? null,
        paymentActionRequiredAt: opts.paymentActionRequiredAt ?? null,
        cardBrand: "visa",
        cardLast4: "4242",
        cardExpMonth: opts.expMonth,
        cardExpYear: opts.expYear,
      });
    }

    // A card marked 10/27 dies on 1 Nov 2027; 20 October is 12 days out, inside
    // the single 30-day band.
    const now = new Date("2027-10-20T00:00:00Z");

    it("is due once, and names the card, the month it dies and the next renewal", async () => {
      const m = await member("expiring@example.org");
      await withCard(m, { expMonth: 10, expYear: 2027, end: new Date("2028-03-01T00:00:00Z") });

      const due = await svc.collectDueCardExpiryReminders(now);
      expect(due).toHaveLength(1);
      expect(due[0]!.kind).toBe("card-expiry:T-30:2027-10");

      const mail = svc.cardExpiryMail(due[0]!);
      expect(mail.key).toBe("membership-card-expiring");
      // The brand comes out of the database lower-case; the member reads the
      // shared formatter's version, the same one the account page uses.
      expect(mail.vars.card).toBe("Visa ending 4242");
      expect(mail.vars.expiry).toBe("October 2027");
      expect(mail.vars.date).toBe("1 March 2028");
      expect(mail.ctaUrl).toMatch(/\/account$/);
    });

    it("answers for one membership as a change would leave it (`asIf`, an agent's set_membership_dates)", async () => {
      const m = await member("asif@example.org");
      await withCard(m, { expMonth: 10, expYear: 2027 });
      await db.update(schema.memberships).set({ status: "lapsed" }).where(eq(schema.memberships.memberId, m));
      const [row] = await db.select({ id: schema.memberships.id }).from(schema.memberships).where(eq(schema.memberships.memberId, m));
      expect(await svc.collectDueCardExpiryReminders(now), "lapsed, so not asked").toHaveLength(0);
      const end = new Date("2028-03-01T00:00:00Z");
      expect(await svc.collectDueCardExpiryReminders(now, { membershipId: row!.id, status: "active", currentPeriodEnd: end })).toHaveLength(1);
      expect(await svc.collectDueCardExpiryReminders(now, { membershipId: row!.id, status: "lapsed", currentPeriodEnd: end })).toHaveLength(0);
    });

    it("is not due twice — the logged send is the once-only key", async () => {
      const m = await member("once@example.org");
      await withCard(m, { expMonth: 10, expYear: 2027 });
      expect(await svc.collectDueCardExpiryReminders(now)).toHaveLength(1);

      await db.insert(schema.memberCommunications).values({ memberId: m, subject: "x", kind: "card-expiry:T-30:2027-10", channel: "email", sentBy: "system" });
      expect(await svc.collectDueCardExpiryReminders(now)).toHaveLength(0);
    });

    it("stops the moment the card changes, and starts again for the new one", async () => {
      // 🛑 THE FAILURE THIS PREVENTS IS THE ONE THAT MAKES THE EMAIL WORTHLESS:
      // chasing a member about a card they replaced last week. The refresh comes
      // from `payment_method.attached` / `.automatically_updated`, and the key
      // is the CARD's expiry, so the replacement is a different conversation.
      const m = await member("replaced@example.org");
      await withCard(m, { expMonth: 10, expYear: 2027 });
      expect(await svc.collectDueCardExpiryReminders(now)).toHaveLength(1);

      await db.update(schema.memberships).set({ cardExpMonth: 9, cardExpYear: 2030, cardLast4: "5555" }).where(eq(schema.memberships.memberId, m));
      expect(await svc.collectDueCardExpiryReminders(now), "the new card is years away").toHaveLength(0);

      // And it is a fresh key when that one's turn comes, not a repeat that the
      // old log row would have swallowed.
      const later = new Date("2030-09-20T00:00:00Z");
      const due = await svc.collectDueCardExpiryReminders(later);
      expect(due).toHaveLength(1);
      expect(due[0]!.kind).toBe("card-expiry:T-30:2030-09");
    });

    it("says nothing to anyone whose card is not going to be charged", async () => {
      // Every one of these has a card on file that expires in twelve days, and
      // for every one of them the email would be wrong. Asserted together
      // because the point is the SET: a single condition dropped from the query
      // starts a wrong conversation with a real member.
      const noSub = await member("no-sub@example.org");
      await withCard(noSub, { expMonth: 10, expYear: 2027, subscription: null }); // nothing will collect on it
      const manual = await member("manual@example.org");
      await withCard(manual, { expMonth: 10, expYear: 2027, renewalType: "manual" }); // renews by hand
      const leaving = await member("leaving@example.org");
      await withCard(leaving, { expMonth: 10, expYear: 2027, cancelAt: new Date("2028-03-01T00:00:00Z") }); // has decided to go
      const failing = await member("failing@example.org");
      await withCard(failing, { expMonth: 10, expYear: 2027, paymentFailedAt: new Date("2027-10-01T00:00:00Z") }); // already asked for a card
      const confirming = await member("confirming@example.org");
      await withCard(confirming, { expMonth: 10, expYear: 2027, paymentActionRequiredAt: new Date("2027-10-01T00:00:00Z") }); // already asked to confirm
      const noExpiry = await member("no-expiry@example.org");
      await db.insert(schema.memberships).values({
        memberId: noExpiry,
        tierId,
        status: "active",
        renewalType: "auto",
        stripeSubscriptionId: "sub_old",
        currentPeriodEnd: new Date("2028-03-01T00:00:00Z"),
        cardBrand: "visa",
        cardLast4: "4242",
      }); // captured before the expiry columns existed — skipped, not guessed at

      expect(await svc.collectDueCardExpiryReminders(now)).toHaveLength(0);
    });

    it("is not due before the window, or once the card has already died", async () => {
      const m = await member("window@example.org");
      await withCard(m, { expMonth: 10, expYear: 2027 });
      expect(await svc.collectDueCardExpiryReminders(new Date("2027-09-15T00:00:00Z")), "47 days out — too early").toHaveLength(0);
      expect(await svc.collectDueCardExpiryReminders(new Date("2027-10-31T00:00:00Z")), "the last day the card works").toHaveLength(1);
      // Past it, the ask has changed: the renewal will fail and `payment-failed`
      // owns that conversation.
      expect(await svc.collectDueCardExpiryReminders(new Date("2027-11-01T00:00:00Z"))).toHaveLength(0);
    });
  });
});
