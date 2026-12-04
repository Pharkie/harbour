import { describe, expect, it } from "vitest";

import {
  ANNUAL_CHECK_OFFSETS,
  annualCheckReminderKind,
  CARD_EXPIRY_OFFSETS,
  cardExpiryMs,
  cardExpiryReminderKind,
  daysUntil,
  dueOffset,
  MEMBERSHIP_AUTO_OFFSETS,
  MEMBERSHIP_INTRO_OFFSETS,
  MEMBERSHIP_MANUAL_OFFSETS,
  membershipCadence,
  membershipCadenceOffsets,
  membershipReminderKind,
  needsStudentCheck,
  registrationDeadlineMs,
  registrationReminderKind,
  REGISTRATION_OFFSETS,
} from "../../src/lib/renewal-reminders.js";

const DAY = 86_400_000;
const at = (d: string) => new Date(d).getTime();

describe("renewal-reminders pure logic", () => {
  it("daysUntil rounds up and goes non-positive past the target", () => {
    const now = at("2026-07-01T00:00:00Z");
    expect(daysUntil(now + 30 * DAY, now)).toBe(30);
    expect(daysUntil(now + 29.5 * DAY, now)).toBe(30); // rounds up
    expect(daysUntil(now, now)).toBe(0);
    expect(daysUntil(now - 2 * DAY, now)).toBeLessThan(0);
  });

  it("dueOffset fires each manual offset once in its own band", () => {
    const now = at("2026-07-01T00:00:00Z");
    const target = (days: number) => now + days * DAY;
    // manual offsets [30, 7]: band (7,30] → 30; band (0,7] → 7.
    expect(dueOffset(MEMBERSHIP_MANUAL_OFFSETS, target(25), now)).toBe(30);
    expect(dueOffset(MEMBERSHIP_MANUAL_OFFSETS, target(8), now)).toBe(30); // still the 30-band (just above 7)
    expect(dueOffset(MEMBERSHIP_MANUAL_OFFSETS, target(7), now)).toBe(7);
    expect(dueOffset(MEMBERSHIP_MANUAL_OFFSETS, target(1), now)).toBe(7);
  });

  it("dueOffset is null too early and once the target has passed", () => {
    const now = at("2026-07-01T00:00:00Z");
    expect(dueOffset(MEMBERSHIP_MANUAL_OFFSETS, now + 40 * DAY, now)).toBeNull(); // beyond loosest
    expect(dueOffset(MEMBERSHIP_MANUAL_OFFSETS, now, now)).toBeNull(); // at target
    expect(dueOffset(MEMBERSHIP_MANUAL_OFFSETS, now - 3 * DAY, now)).toBeNull(); // lapsed
  });

  it("single-offset auto cadence fires from its window down to the day before", () => {
    const now = at("2026-07-01T00:00:00Z");
    expect(dueOffset(MEMBERSHIP_AUTO_OFFSETS, now + 14 * DAY, now)).toBe(14);
    expect(dueOffset(MEMBERSHIP_AUTO_OFFSETS, now + 1 * DAY, now)).toBe(14);
    expect(dueOffset(MEMBERSHIP_AUTO_OFFSETS, now + 15 * DAY, now)).toBeNull();
  });

  it("registration cadence has three bands to a 30 June deadline", () => {
    expect(registrationDeadlineMs(2026, "june")).toBe(Date.UTC(2026, 5, 30));
    const deadline = registrationDeadlineMs(2026, "june");
    const june1 = at("2026-06-01T00:00:00Z"); // ~29 days out
    const june20 = at("2026-06-20T00:00:00Z"); // 10 days out
    const june25 = at("2026-06-25T00:00:00Z"); // 5 days out
    expect(dueOffset(REGISTRATION_OFFSETS, deadline, june1)).toBe(30);
    expect(dueOffset(REGISTRATION_OFFSETS, deadline, june20)).toBe(14);
    expect(dueOffset(REGISTRATION_OFFSETS, deadline, june25)).toBe(7);
  });

  it("and the same three bands to the October round's 31 October deadline", () => {
    expect(registrationDeadlineMs(2026, "october")).toBe(Date.UTC(2026, 9, 31));
    const deadline = registrationDeadlineMs(2026, "october");
    // The first band opens the morning submissions do, 1 October, as 1 June
    // does in the June round.
    expect(dueOffset(REGISTRATION_OFFSETS, deadline, at("2026-09-30T08:00:00Z"))).toBeNull();
    expect(dueOffset(REGISTRATION_OFFSETS, deadline, at("2026-10-01T08:00:00Z"))).toBe(30);
    expect(dueOffset(REGISTRATION_OFFSETS, deadline, at("2026-10-20T08:00:00Z"))).toBe(14);
    expect(dueOffset(REGISTRATION_OFFSETS, deadline, at("2026-10-25T08:00:00Z"))).toBe(7);
    expect(dueOffset(REGISTRATION_OFFSETS, deadline, at("2026-10-31T08:00:00Z"))).toBeNull();
  });

  it("opens the annual check's one window 30 days before the anniversary, and not after it", () => {
    const now = at("2026-07-01T00:00:00Z");
    const target = (days: number) => now + days * DAY;
    expect(dueOffset(ANNUAL_CHECK_OFFSETS, target(30), now)).toBe(30);
    expect(dueOffset(ANNUAL_CHECK_OFFSETS, target(1), now)).toBe(30);
    expect(dueOffset(ANNUAL_CHECK_OFFSETS, target(31), now)).toBeNull(); // too early
    // 🛑 AND NOTHING ONCE THE DATE IS PAST, which for a life member is not a
    // lapse but the next cycle opening. `lifeCycleEnd` has already rolled to the
    // following anniversary by then, so the collector is asking about a target a
    // year out — this is the arithmetic that keeps a member funnelled at sign-in
    // from also being emailed the week after.
    expect(dueOffset(ANNUAL_CHECK_OFFSETS, now, now)).toBeNull();
    expect(dueOffset(ANNUAL_CHECK_OFFSETS, target(-3), now)).toBeNull();
    // One offset, not the manual pair: nothing lapses, so there is no second
    // chase. The band runs all the way down to the day itself.
    expect(ANNUAL_CHECK_OFFSETS).toEqual([30]);
  });

  it("builds distinct once-only idempotency keys", () => {
    expect(membershipReminderKind("auto", 14, 2027)).toBe("renewal:membership:auto:T-14:2027");
    expect(membershipReminderKind("manual", 7, 2027)).toBe("renewal:membership:manual:T-7:2027");
    expect(registrationReminderKind(30, 2026)).toBe("renewal:registration:T-30:2026");
    // The annual check is keyed on the cycle's DATE, which is `toCycleKey`'s
    // output and the string `member_renewal_checks.cycle_end` stores.
    expect(annualCheckReminderKind(30, "2027-08-21")).toBe("renewal:annual-check:T-30:2027-08-21");
    // Different period → different key (next year renews afresh).
    expect(membershipReminderKind("manual", 7, 2028)).not.toBe(membershipReminderKind("manual", 7, 2027));
    expect(annualCheckReminderKind(30, "2028-08-21")).not.toBe(annualCheckReminderKind(30, "2027-08-21"));
  });
});

describe("which cadence a membership's renewal runs on", () => {
  const yearEnd = new Date("2027-10-03T09:30:00Z");
  const freeYear = { introductoryUntil: yearEnd, currentPeriodEnd: yearEnd };

  it("a free year with nothing to charge it gets the free year's own cadence", () => {
    expect(membershipCadence({ ...freeYear, hasSubscription: false, renewalType: "manual" })).toBe("free-year");
    expect(membershipCadenceOffsets("free-year")).toBe(MEMBERSHIP_INTRO_OFFSETS);
  });

  it("🛑 a free year with a card added is an auto-renewal: Stripe charges it when the year ends", () => {
    // Card capture anchors the subscription on `introductory_until` and leaves
    // the period end on the stamp, so the period closing is still the free one.
    expect(membershipCadence({ ...freeYear, hasSubscription: true, renewalType: "auto" })).toBe("auto");
    expect(membershipCadenceOffsets("auto")).toBe(MEMBERSHIP_AUTO_OFFSETS);
  });

  it("the subscription decides, not the card or the column", () => {
    // `auto` with nothing charging it: the WordPress import's shape.
    expect(membershipCadence({ introductoryUntil: null, currentPeriodEnd: yearEnd, hasSubscription: false, renewalType: "auto" })).toBe("manual");
    expect(membershipCadence({ introductoryUntil: null, currentPeriodEnd: yearEnd, hasSubscription: true, renewalType: "auto" })).toBe("auto");
    expect(membershipCadence({ introductoryUntil: null, currentPeriodEnd: yearEnd, hasSubscription: true, renewalType: "manual" })).toBe("manual");
    expect(membershipCadenceOffsets("manual")).toBe(MEMBERSHIP_MANUAL_OFFSETS);
  });

  it("is the free year's only while the period closing is the free one", () => {
    // The stamp is never cleared. A period one millisecond past it is a year
    // somebody renewed, and nothing about it is free.
    const paidOn = new Date(yearEnd.getTime() + 1);
    expect(membershipCadence({ introductoryUntil: yearEnd, currentPeriodEnd: paidOn, hasSubscription: false, renewalType: "manual" })).toBe("manual");
    expect(membershipCadence({ introductoryUntil: yearEnd, currentPeriodEnd: new Date(yearEnd.getTime() - 1), hasSubscription: false, renewalType: "manual" })).toBe("free-year");
  });
});

describe("the student \"still in training?\" ask", () => {
  const periodEnd = new Date("2026-10-01T00:00:00Z");

  it("asks a member on a training tier who has never answered", () => {
    expect(needsStudentCheck({ asksStillTraining: true, answeredAt: null, currentPeriodEnd: periodEnd })).toBe(true);
  });

  // 🛑 THE TIER SAYS SO, NOT THE SLUG. Testing `tierSlug !== "student"`, here or
  // in `getStudentCheck`, would never ask a second training-shaped tier added on
  // the tiers screen.
  it("does not ask anyone whose tier does not ask", () => {
    expect(needsStudentCheck({ asksStillTraining: false, answeredAt: null, currentPeriodEnd: periodEnd })).toBe(false);
  });

  it("stops asking once they've answered for this cycle", () => {
    // Answered three weeks before the renewal date — the run-up they're in now. A
    // manual renewer gets reminders at 30 AND 7 days, so without this the second one
    // asks again and reads as "we didn't get your answer".
    const answeredAt = new Date(periodEnd.getTime() - 21 * DAY);
    expect(needsStudentCheck({ asksStillTraining: true, answeredAt, currentPeriodEnd: periodEnd })).toBe(false);
  });

  it("asks again next year", () => {
    // Last year's answer, one day before this cycle opened. The question is annual —
    // treating an old answer as current is how someone stays on the student rate for
    // eight years, which is the thing already sitting in the WP data.
    const answeredAt = new Date(periodEnd.getTime() - 366 * DAY);
    expect(needsStudentCheck({ asksStillTraining: true, answeredAt, currentPeriodEnd: periodEnd })).toBe(true);
  });
});

describe("when a saved card actually dies", () => {
  // 🛑 THE WHOLE POINT OF THIS BLOCK IS THE OFF-BY-A-MONTH. A card marked 10/27
  // is good all through October and dead on 1 November. Reading its expiry as
  // "1 October" would send every notice a month early, and a member holding a
  // card that plainly says 10/27 would read an email that was wrong in a way
  // they could see.
  it("puts the end of the card's life at the start of the FOLLOWING month", () => {
    expect(cardExpiryMs(10, 2027)).toBe(Date.UTC(2027, 10, 1)); // 1 Nov 2027
    expect(new Date(cardExpiryMs(10, 2027)!).toISOString()).toBe("2027-11-01T00:00:00.000Z");
  });

  it("rolls December into the next January rather than into month 13", () => {
    expect(new Date(cardExpiryMs(12, 2027)!).toISOString()).toBe("2028-01-01T00:00:00.000Z");
  });

  it("refuses a pair Stripe could not have sent, rather than guessing", () => {
    // Both columns are nullable — every card captured before the migration that
    // added them has neither — and a half-filled row must be skipped, not
    // half-read.
    expect(cardExpiryMs(null, 2027)).toBeNull();
    expect(cardExpiryMs(10, null)).toBeNull();
    expect(cardExpiryMs(0, 2027)).toBeNull();
    expect(cardExpiryMs(13, 2027)).toBeNull();
    expect(cardExpiryMs(10.5, 2027)).toBeNull();
    // Stripe's `exp_year` is "Four-digit number"; a two-digit one is somebody
    // having stored what is printed on the card instead of what Stripe sent.
    expect(cardExpiryMs(10, 27)).toBeNull();
  });

  it("is due through the month before the card dies, and not a day after it", () => {
    const dies = cardExpiryMs(10, 2027)!; // 1 Nov 2027
    const at = (ms: number) => dueOffset(CARD_EXPIRY_OFFSETS, dies, ms);
    expect(at(dies - 40 * DAY)).toBeNull(); // too early — nothing to say yet
    expect(at(dies - 30 * DAY)).toBe(30); // the notice fires
    expect(at(dies - 1 * DAY)).toBe(30); // still the same one; the log stops a second
    // 🛑 NOTHING ONCE IT HAS GONE. The card is now dead and the ask has changed:
    // the renewal will fail and `payment-failed` owns that conversation.
    expect(at(dies)).toBeNull();
    expect(at(dies + DAY)).toBeNull();
  });

  it("keys the once-only log on the card's own expiry, so a replacement is told about separately", () => {
    expect(cardExpiryReminderKind(30, 2027, 10)).toBe("card-expiry:T-30:2027-10");
    // Zero-padded, so a member's log sorts and reads the same for every month.
    expect(cardExpiryReminderKind(30, 2028, 1)).toBe("card-expiry:T-30:2028-01");
    // A different card is a different key, which is what lets a member who
    // replaces a card be warned again three years later and never in between.
    expect(cardExpiryReminderKind(30, 2027, 10)).not.toBe(cardExpiryReminderKind(30, 2030, 9));
  });
});
