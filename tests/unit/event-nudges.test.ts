import { describe, expect, it } from "vitest";

import { BOOKED_THIS_WEEK_FROM, MOST_NUDGES, WEEKS_TO_GO_FROM, eventNudges, timeToGo, type NudgeFacts } from "../../src/lib/event-nudges.js";

// What a public page may say to encourage a booking: each line a fact, shown
// only while it is true, most compelling first. The counts behind them are
// measured against a database in
// tests/integration/event-nudges.integration.test.ts; this is the rule.

// Saturday 26 September 2026, 11:00 in London.
const NOW = new Date("2026-09-26T10:00:00Z");
/** 18:30 London time, `days` calendar days from NOW. BST throughout. */
const inDays = (days: number) => new Date(Date.UTC(2026, 8, 26 + days, 17, 30));

const facts = (over: Partial<NudgeFacts> = {}): NudgeFacts => ({
  places: { capacity: 150, booked: 40 },
  startsAt: inDays(100),
  bookedThisWeek: 0,
  previousSoldOut: null,
  ...over,
});

describe("timeToGo", () => {
  it("starts eight weeks out, in whole weeks", () => {
    expect(WEEKS_TO_GO_FROM).toBe(8);
    expect(timeToGo(inDays(57), NOW)).toBeNull();
    expect(timeToGo(inDays(56), NOW)).toBe("8 weeks to go");
    expect(timeToGo(inDays(45), NOW)).toBe("6 weeks to go");
    expect(timeToGo(inDays(14), NOW)).toBe("2 weeks to go");
    expect(timeToGo(inDays(13), NOW)).toBe("1 week to go");
    expect(timeToGo(inDays(7), NOW)).toBe("1 week to go");
  });

  it("counts days in the last week, then says tomorrow and today", () => {
    expect(timeToGo(inDays(6), NOW)).toBe("6 days to go");
    expect(timeToGo(inDays(2), NOW)).toBe("2 days to go");
    expect(timeToGo(inDays(1), NOW)).toBe("Tomorrow");
    expect(timeToGo(inDays(0), NOW)).toBe("Today");
  });

  it("counts LONDON days, not 24-hour spans", () => {
    // 23:30 tonight to 00:30 tomorrow is one hour and one day.
    const lateTonight = new Date("2026-09-26T22:30:00Z");
    expect(timeToGo(new Date("2026-09-26T23:30:00Z"), lateTonight)).toBe("Tomorrow");
  });
});

describe("eventNudges", () => {
  it("says nothing when nothing is true", () => {
    expect(eventNudges(facts(), NOW)).toEqual([]);
  });

  it("says a week's bookings only from five", () => {
    expect(BOOKED_THIS_WEEK_FROM).toBe(5);
    expect(eventNudges(facts({ bookedThisWeek: 4 }), NOW)).toEqual([]);
    expect(eventNudges(facts({ bookedThisWeek: 5 }), NOW)).toEqual(["5 booked this week"]);
    expect(eventNudges(facts({ bookedThisWeek: 14 }), NOW)).toEqual(["14 booked this week"]);
  });

  it("names the previous one for what it was", () => {
    expect(eventNudges(facts({ previousSoldOut: "conference-last-year" }), NOW)).toEqual(["Last year’s conference sold out"]);
    expect(eventNudges(facts({ previousSoldOut: "conference" }), NOW)).toEqual(["The last conference sold out"]);
    expect(eventNudges(facts({ previousSoldOut: "other" }), NOW)).toEqual(["The last one sold out"]);
  });

  it("orders them most compelling first: places short, this week, last time, the countdown", () => {
    const all = eventNudges(
      facts({ places: { capacity: 150, booked: 144 }, bookedThisWeek: 14, previousSoldOut: "conference-last-year", startsAt: inDays(45) }),
      NOW,
    );
    expect(all).toEqual(["Only 6 places left", "14 booked this week", "Last year’s conference sold out", "6 weeks to go"]);
    // The panel shows two of them.
    expect(MOST_NUDGES).toBe(2);
  });

  it("🛑 puts the early rate's closing day FIRST, and names the reader's own rate", () => {
    const tiers = [
      { label: "Early bird", pricePennies: 6000, audience: "public" as const, onSaleUntil: "2026-10-01" },
      { label: "Standard", pricePennies: 8000, audience: "public" as const, onSaleUntil: null },
      { label: "Member early bird", pricePennies: 4500, audience: "members" as const, onSaleUntil: "2026-10-08" },
      { label: "Member", pricePennies: 6000, audience: "members" as const, onSaleUntil: null },
    ];
    const lines = (isMember: boolean) =>
      eventNudges(facts({ places: { capacity: 150, booked: 144 }, bookedThisWeek: 14, startsAt: inDays(45), tiers, isMember }), NOW);
    expect(lines(false).slice(0, MOST_NUDGES)).toEqual(["Early bird ends 1 October", "Only 6 places left"]);
    expect(lines(true)[0]).toBe("Member early bird ends 8 October");
    // Once it has ended there is nothing to say about it.
    expect(eventNudges(facts({ tiers: [{ ...tiers[0]!, onSaleUntil: "2026-09-25" }, tiers[1]!] }), NOW)).toEqual([]);
  });

  it("says nothing encouraging about a full event", () => {
    // It says "No places available." instead, and "14 booked this week" beside
    // that is a boast.
    expect(eventNudges(facts({ places: { capacity: 150, booked: 150 }, bookedThisWeek: 14, startsAt: inDays(10) }), NOW)).toEqual([]);
  });

  it("says nothing once the event has started", () => {
    expect(eventNudges(facts({ startsAt: new Date(NOW.getTime() - 60_000), bookedThisWeek: 9 }), NOW)).toEqual([]);
  });

  it("an uncapped event can still be encouraged, but never with a count of places", () => {
    expect(eventNudges(facts({ places: { capacity: null, booked: 300 }, bookedThisWeek: 7, startsAt: inDays(20) }), NOW)).toEqual([
      "7 booked this week",
      "2 weeks to go",
    ]);
  });
});
