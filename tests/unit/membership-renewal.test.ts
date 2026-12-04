import { describe, expect, it } from "vitest";

import { awaitsCard, freeYearAwaitsCard, isOverdueRenewal, type RenewalFacts } from "../../src/lib/membership-renewal";

/**
 * THE DATE THE TWO ASKS TURN ON.
 *
 * 🛑 `isOverdueRenewal` decides which of two buttons a member is shown, and it
 * turns on ONE date: past their period end they are asked to RENEW (money now,
 * through `startJoin`), and before it they are asked to ADD A CARD (a
 * subscription anchored on a future date, which is the only kind of anchor
 * Stripe accepts). Get it the wrong side of the line and the member is either
 * charged a year today under a button that said "add a card", or handed a card
 * that anchors on a date in the past, sells nothing, and lets them lapse
 * holding it.
 *
 * The fixtures elsewhere sit ten days out and mid-year, so nine days of slack
 * in the comparison (`currentPeriodEnd.getTime() <= now.getTime() + 9 * 864e5`)
 * fits between them unnoticed.
 *
 * So: the boundary itself, to the second. These are pure-function tests over a
 * plain object — the point is the COMPARISON, and a browser cannot see it.
 */

/** A member the WordPress import creates: Active, on a billable tier, no
 *  subscription, no `cancel_at` — the population `awaitsCard` exists for, and
 *  the only one `isOverdueRenewal` can ever be true of. */
const migratedMember = (currentPeriodEnd: Date | null): RenewalFacts => ({
  status: "Active",
  billable: true,
  inIntroductoryYear: false,
  hasCard: false,
  hasSubscription: false,
  cancelAt: null,
  currentPeriodEnd,
});

const NOW = new Date("2026-09-06T12:00:00.000Z");
const SECOND = 1000;

describe("isOverdueRenewal — the boundary", () => {
  it("is overdue one second AFTER the period ends", () => {
    const f = migratedMember(new Date(NOW.getTime() - SECOND));
    expect(isOverdueRenewal(f, NOW)).toBe(true);
  });

  it("is overdue AT the instant the period ends — the comparison is `<=`, not `<`", () => {
    // 🛑 THE HALF A MUTATION IS LIKELIEST TO MOVE, and the one with a real
    // reader behind it: a period ending at midnight is over at midnight. `<`
    // would offer that member card capture with an anchor of "now", which
    // Stripe refuses.
    const f = migratedMember(new Date(NOW.getTime()));
    expect(isOverdueRenewal(f, NOW)).toBe(true);
  });

  it("is NOT overdue one second BEFORE the period ends", () => {
    const f = migratedMember(new Date(NOW.getTime() + SECOND));
    expect(isOverdueRenewal(f, NOW)).toBe(false);
  });

  it("gives the date no slack at all — a day inside the year is a day inside it", () => {
    // The mutation that survived every suite in the repo. One day, one week and
    // nine days out are all still card-capture members, and each of them is a
    // member the seed does not happen to hold.
    for (const days of [1, 7, 9, 30]) {
      const f = migratedMember(new Date(NOW.getTime() + days * 86_400 * SECOND));
      expect(isOverdueRenewal(f, NOW), `${days} day(s) before the end must not read as overdue`).toBe(false);
    }
    for (const days of [1, 7, 9, 30]) {
      const f = migratedMember(new Date(NOW.getTime() - days * 86_400 * SECOND));
      expect(isOverdueRenewal(f, NOW), `${days} day(s) after the end must read as overdue`).toBe(true);
    }
  });

  it("defaults `now` to the clock, so a caller that passes nothing still gets the right answer", () => {
    // Both services pass an explicit `now`; the default is what a new caller
    // gets, and a default of "the epoch" would make every member overdue.
    expect(isOverdueRenewal(migratedMember(new Date(Date.now() - 60_000)))).toBe(true);
    expect(isOverdueRenewal(migratedMember(new Date(Date.now() + 60_000)))).toBe(false);
  });
});

describe("isOverdueRenewal — who it can be true of at all", () => {
  // 🛑 THE BOUNDARY IS ONLY INTERESTING INSIDE `awaitsCard`. Every test above
  // holds a member who is already in that population; these pin that the date
  // cannot drag anybody else in, because "past their renewal date" is true of
  // most lapsed members and of everybody who cancelled.
  const longPast = new Date(NOW.getTime() - 400 * 86_400 * SECOND);

  it("is false for an indefinite membership, which is never overdue", () => {
    expect(isOverdueRenewal(migratedMember(null), NOW)).toBe(false);
    expect(awaitsCard(migratedMember(null)), "they are still asked for a card").toBe(true);
  });

  it("is false for a member who has a subscription collecting", () => {
    expect(isOverdueRenewal({ ...migratedMember(longPast), hasSubscription: true }, NOW)).toBe(false);
  });

  it("is false for a member who asked it to stop", () => {
    // They switched something off; "you are overdue, renew now" accuses them of
    // forgetting.
    expect(isOverdueRenewal({ ...migratedMember(longPast), cancelAt: new Date(NOW) }, NOW)).toBe(false);
  });

  it("is false inside a granted free year, whose own ask is `freeYearAwaitsCard`", () => {
    const freeYear = { ...migratedMember(longPast), inIntroductoryYear: true };
    expect(isOverdueRenewal(freeYear, NOW)).toBe(false);
    expect(awaitsCard(freeYear)).toBe(false);
    // And the other predicate does claim them — how the membership was SET UP is
    // not part of either question, so this holds whatever `renewal_type` says.
    expect(freeYearAwaitsCard(freeYear)).toBe(true);
  });

  it("is false once the nightly sweep has lapsed them", () => {
    expect(isOverdueRenewal({ ...migratedMember(longPast), status: "Lapsed" }, NOW)).toBe(false);
  });

  it("is false on a tier that collects nothing — a life membership is never overdue", () => {
    const life = { ...migratedMember(longPast), billable: false };
    expect(isOverdueRenewal(life, NOW)).toBe(false);
    expect(awaitsCard(life), "and nothing asks them for a card").toBe(false);
  });
});

/**
 * MOST OF THE REGISTER IS WAITING FOR A CARD.
 *
 * On the dev seed, `auto` with no card and no subscription is 527 memberships,
 * `manual` with neither 107, and `auto` holding both 3. A predicate that
 * requires `renewal_type = 'manual'` tells the 527 nothing is needed.
 *
 * They are the ordinary shape of the WordPress import, not a dormant-Stripe
 * artefact: their subscription lives in WordPress's own Stripe account and does
 * not come across, so no key being switched on will ever produce one. Read as
 * "fine", they would walk the cut-over to "Setup complete" with nothing that
 * would collect, and the account card would offer them no button either.
 *
 * Each test below is a member, not a column.
 */
describe("awaitsCard — what will COLLECT, not what the row intends", () => {
  const inAYear = new Date(NOW.getTime() + 300 * 86_400 * SECOND);

  it("asks an `auto` membership with no subscription — the 527", () => {
    // The only facts that matter are on the object: live, billable, nothing
    // charging it, not cancelled. `renewal_type` is not among them.
    expect(awaitsCard(migratedMember(inAYear))).toBe(true);
  });

  it("does not ask a membership something is already collecting", () => {
    expect(awaitsCard({ ...migratedMember(inAYear), hasSubscription: true })).toBe(false);
  });

  it("does not ask a membership on a tier that collects nothing", () => {
    // A life member is Active, has no subscription and has no `cancel_at`, so
    // without the tier check they satisfy every other clause, and the cut-over
    // would draw them a payment step for a £0 tier.
    expect(awaitsCard({ ...migratedMember(null), billable: false })).toBe(false);
  });

  it("still holds a card on file to be no answer on its own", () => {
    // A card capture writes `card_last4` BEFORE it asks Stripe for the
    // subscription, so a member whose subscription was refused holds a card that
    // nothing is charging. Widening the predicate must not quietly re-admit
    // "they have a card, so they are fine".
    expect(awaitsCard({ ...migratedMember(inAYear), hasCard: true })).toBe(true);
  });
});
