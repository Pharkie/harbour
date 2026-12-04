import { describe, expect, it } from "vitest";

import {
  cardBrandLabel,
  cardExpiryLabel,
  cardLabel,
  dayHeading,
  eventDateParts,
  eventDays,
  eventSpansDays,
  eventWhen,
  fullDate,
  londonDayKey,
  londonDayRange,
  longDate,
  londonLocalToUtc,
  londonTime,
  pounds,
  priceLine,
  tierPrice,
  tierRate,
  timeRange,
} from "../../src/lib/format.js";

// Display formatters render in Europe/London regardless of server locale, so
// these pin BST vs GMT handling and the price/£ formatting.

describe("date formatters (Europe/London)", () => {
  const summer = new Date("2026-07-14T10:00:00+01:00"); // BST
  const winter = new Date("2026-02-18T18:30:00+00:00"); // GMT

  it("breaks a date into calendar-block parts", () => {
    expect(eventDateParts(summer)).toEqual({ dow: "Tue", day: "14", mon: "Jul", year: "2026" });
  });

  it("formats a full date", () => {
    expect(fullDate(summer)).toBe("Tue 14 Jul 2026");
  });

  it("spells the month out for prose, and resolves the instant in London", () => {
    // The receipts', reminders' and certificates' one shared format. No weekday
    // and no comma: it goes in a sentence, not a table.
    expect(longDate(summer)).toBe("14 July 2026");
    expect(longDate(winter)).toBe("18 February 2026");
    // 🛑 THE HOUR THAT MATTERS. 23:30Z on 13 July is already the 14th in BST,
    // and a formatter that forgot the time zone would put a member's renewal
    // receipt a day early.
    expect(longDate(new Date("2026-07-13T23:30:00Z"))).toBe("14 July 2026");
  });

  it("shows BST in summer and GMT in winter", () => {
    expect(timeRange(summer, new Date("2026-07-14T12:00:00+01:00"))).toBe("10:00 – 12:00 BST");
    expect(timeRange(winter, new Date("2026-02-18T20:00:00+00:00"))).toBe("18:30 – 20:00 GMT");
  });

  it("omits the dash when there is no end time", () => {
    expect(timeRange(summer, null)).toBe("10:00 BST");
  });

  it("names both zones when the clocks change during an event", () => {
    // BST ends at 02:00 on Sun 25 Oct 2026 and starts at 01:00 on Sun 29 Mar.
    expect(timeRange(new Date("2026-10-24T09:00:00+01:00"), new Date("2026-10-25T17:00:00+00:00"))).toBe("09:00 BST – 17:00 GMT");
    expect(timeRange(new Date("2026-03-28T10:00:00+00:00"), new Date("2026-03-29T16:00:00+01:00"))).toBe("10:00 GMT – 16:00 BST");
  });

  it("parses a datetime-local (London wall-clock) back to the right UTC instant", () => {
    // BST: 10:00 London = 09:00Z
    expect(londonLocalToUtc("2026-07-14T10:00").toISOString()).toBe("2026-07-14T09:00:00.000Z");
    // GMT: 09:00 London = 09:00Z
    expect(londonLocalToUtc("2026-12-21T09:00").toISOString()).toBe("2026-12-21T09:00:00.000Z");
  });
});

describe("an event's day or days (Europe/London)", () => {
  const at = (iso: string) => new Date(iso);

  it("is the one day, exactly as before, when the event starts and ends on it", () => {
    const start = at("2026-07-14T10:00:00+01:00");
    expect(eventDays(start, at("2026-07-14T12:00:00+01:00"))).toBe(fullDate(start));
    expect(eventDays(start, null)).toBe("Tue 14 Jul 2026");
    expect(eventDays(start, at("2026-07-14T12:00:00+01:00"), { short: true })).toBe("14 Jul");
    expect(eventSpansDays(start, null)).toBe(false);
  });

  it("is a range when the event ends on a later day, saying the shared month and year once", () => {
    const sat = at("2026-11-07T09:00:00Z");
    const sun = at("2026-11-08T17:00:00Z");
    expect(eventDays(sat, sun)).toBe("Sat 7 – Sun 8 Nov 2026");
    expect(eventDays(sat, sun, { short: true })).toBe("7 – 8 Nov");
    expect(eventWhen(sat, sun)).toBe("Sat 7 – Sun 8 Nov 2026, 09:00\u00a0–\u00a017:00\u00a0GMT");
    expect(eventDays(at("2026-10-31T09:00:00Z"), at("2026-11-01T17:00:00Z"))).toBe("Sat 31 Oct – Sun 1 Nov 2026");
    expect(eventDays(at("2026-10-31T09:00:00Z"), at("2026-11-01T17:00:00Z"), { short: true })).toBe("31 Oct – 1 Nov");
    expect(eventDays(at("2026-12-31T19:00:00Z"), at("2027-01-01T02:00:00Z"))).toBe("Thu 31 Dec 2026 – Fri 1 Jan 2027");
  });

  it("holds across both UK clock changes", () => {
    const autumn = [at("2026-10-24T09:00:00+01:00"), at("2026-10-25T17:00:00+00:00")] as const;
    expect(eventDays(...autumn)).toBe("Sat 24 – Sun 25 Oct 2026");
    expect(eventWhen(...autumn)).toBe("Sat 24 – Sun 25 Oct 2026, 09:00\u00a0BST\u00a0–\u00a017:00\u00a0GMT");
    const spring = [at("2026-03-28T10:00:00+00:00"), at("2026-03-29T16:00:00+01:00")] as const;
    expect(eventDays(...spring)).toBe("Sat 28 – Sun 29 Mar 2026");
    // An evening that runs past midnight on the night the clocks go back.
    expect(eventDays(at("2026-10-24T22:00:00+01:00"), at("2026-10-25T01:30:00+00:00"))).toBe("Sat 24 – Sun 25 Oct 2026");
  });

  it("counts London's days, not UTC's", () => {
    // 23:30 to 00:30 BST crosses midnight in London and not in UTC (22:30Z, 23:30Z).
    expect(eventDays(at("2026-07-14T23:30:00+01:00"), at("2026-07-15T00:30:00+01:00"))).toBe("Tue 14 – Wed 15 Jul 2026");
    // 00:30 to 03:00 BST crosses midnight in UTC (23:30Z, 02:00Z) and not in London.
    expect(eventDays(at("2026-07-15T00:30:00+01:00"), at("2026-07-15T03:00:00+01:00"))).toBe("Wed 15 Jul 2026");
  });

  it("keeps an evening that ends at midnight on its own day, and ignores an end before the start", () => {
    expect(eventDays(at("2026-11-07T19:00:00Z"), at("2026-11-08T00:00:00Z"))).toBe("Sat 7 Nov 2026");
    expect(eventDays(at("2026-07-14T19:00:00+01:00"), at("2026-07-15T00:00:00+01:00"))).toBe("Tue 14 Jul 2026");
    expect(eventDays(at("2026-11-07T19:00:00Z"), at("2026-11-07T18:00:00Z"))).toBe("Sat 7 Nov 2026");
  });
});

describe("price formatters", () => {
  it("drops .00 but keeps real pence", () => {
    expect(pounds(1800)).toBe("£18");
    expect(pounds(1850)).toBe("£18.50");
    expect(pounds(0)).toBe("£0");
  });

  it("groups thousands, as a total on the money list needs", () => {
    expect(pounds(3474100)).toBe("£34,741");
    expect(pounds(123456)).toBe("£1,234.56");
    expect(pounds(99900)).toBe("£999");
  });

  // A membership tier has ONE price and zero means one thing: granted, not sold.
  // `pounds` keeps saying "£0" because an event ticket's zero is a different
  // claim — the pair above decides that one.
  it("calls a zero-priced membership tier Free, and prices the rest", () => {
    expect(tierPrice(0)).toBe("Free");
    expect(tierPrice(5000)).toBe("£50");
    expect(tierPrice(3550)).toBe("£35.50");
  });

  // 🛑 THE HOUSE FORM IS "£50 a year". The joiner is pinned here so no caller
  // writes out its own rendering ("£50/year" a click away from "£50 a year").
  it("joins a tier's price to its interval, one way", () => {
    expect(tierRate(5000, "year")).toBe("£50 a year");
    expect(tierRate(3500, "month")).toBe("£35 a month");
  });

  // The account service hands its pages a rendered price and a separate
  // interval, so the joiner has to take one as well as the other — a formatter
  // those pages cannot call is one they go on writing by hand.
  it("takes an already-rendered price too", () => {
    expect(tierRate("£60", "year")).toBe("£60 a year");
  });

  // A tier that bills nothing is granted, not sold, so it is not charged per
  // anything: never "Free a year".
  it("never puts an interval on a free tier", () => {
    expect(tierRate(0, "year")).toBe("Free");
    expect(tierRate("Free", "year")).toBe("Free");
  });

  it("says the price alone where a tier has no interval", () => {
    expect(tierRate(5000, null)).toBe("£50");
  });

  it("builds a public/member price line", () => {
    expect(priceLine(1200, 1800)).toBe("£18 / £12 members");
  });

  it("says Free when both prices are zero", () => {
    expect(priceLine(0, 0)).toBe("Free");
  });

  it("calls out free-to-members", () => {
    expect(priceLine(0, 800)).toBe("£8 / Free members");
  });

  it("shows a single price when there's no member rate or they match", () => {
    expect(priceLine(null, 1800)).toBe("£18");
    expect(priceLine(1800, 1800)).toBe("£18");
  });

  // No price SET is not a price of zero. Both columns are null exactly when an
  // event has no ticket tiers, and "Free" there would publish "Book — Free" for
  // a paid conference whose own booking panel says tickets aren't on sale yet.
  it("says Pricing TBA when no price is set at all, never Free", () => {
    expect(priceLine(null, null)).toBe("Pricing TBA");
    // …and still says Free for an event that really is free (a public tier at £0
    // derives publicPricePennies = 0, not null).
    expect(priceLine(null, 0)).toBe("Free");
  });

  it("never advertises a member discount that isn't one", () => {
    // The Society conference's real tiers: Member £65, Standard £95, Student/unwaged
    // £45. deriveFromTiers takes the cheapest per audience, so the pair is the
    // CONCESSION against the member rate, and "£45 / £65 members" would tell the
    // public that members pay £20 more, under "Members attend at the reduced rate".
    expect(priceLine(6500, 4500)).toBe("From £45");
    // The ordinary case is untouched: a genuine discount still reads as one.
    expect(priceLine(1200, 1800)).toBe("£18 / £12 members");
  });
});

// `viewerPriceLine` lives in lib/event-price.ts and reads the tiers:
// tests/unit/event-price.test.ts.

// The Activity trail groups its rows into days (src/admin/AuditTrail.tsx). Which
// DAY an entry belongs to is the one fact an audit trail exists to settle, so the
// grouping is London's calendar day, never the reader's machine.
describe("day grouping", () => {
  it("files an instant under its LONDON day, not UTC's", () => {
    // 00:30 BST on the 29th is 23:30 UTC on the 28th. A UTC key would head this
    // row with the wrong date, on the screen whose whole job is the date.
    expect(londonDayKey(new Date("2026-08-28T23:30:00Z"))).toBe("2026-08-29");
    expect(londonDayKey(new Date("2026-02-18T23:30:00Z"))).toBe("2026-02-18"); // GMT: no shift
  });

  it("bounds a report period by LONDON days, so BST money lands in the right month", () => {
    // July 2026 is BST. A period built as UTC days starts at 00:00Z = 01:00
    // London, so a payment at 00:30 on 1 July would fall OUTSIDE July and be
    // reported in June, on the annual accounts.
    const july = londonDayRange("2026-07-01", "2026-07-31");
    expect(july.start.toISOString()).toBe("2026-06-30T23:00:00.000Z");
    expect(july.endExclusive.toISOString()).toBe("2026-07-31T23:00:00.000Z");

    // The 00:30 London payment on the 1st is inside; the 00:30 London payment on
    // 1 August is not, and neither bound can be reached by an off-by-one hour.
    const firstHour = new Date("2026-06-30T23:30:00Z"); // 00:30 BST, 1 July
    const nextMonth = new Date("2026-07-31T23:30:00Z"); // 00:30 BST, 1 August
    expect(firstHour >= july.start && firstHour < july.endExclusive).toBe(true);
    expect(nextMonth < july.endExclusive).toBe(false);
    // And the last instant of the period is in, sub-second rows included — the
    // reason the upper bound is exclusive rather than `<= 23:59:59`.
    expect(new Date("2026-07-31T22:59:59.400Z") < july.endExclusive).toBe(true);
  });

  it("leaves a GMT month exactly where it was", () => {
    // No offset in February, so the London shift must be a no-op here: a
    // regression that shifted every month by an hour would otherwise pass the BST
    // case alone.
    const feb = londonDayRange("2026-02-01", "2026-02-28");
    expect(feb.start.toISOString()).toBe("2026-02-01T00:00:00.000Z");
    expect(feb.endExclusive.toISOString()).toBe("2026-03-01T00:00:00.000Z");
  });

  it("counts the 25-hour day the clocks go back, by calendar and not by 24 hours", () => {
    // 25 October 2026 is the BST→GMT switch. A period ending that day is 25 hours
    // long; an exclusive bound built by adding 86_400_000 would close it an hour
    // early and drop the last hour of the last day.
    const week = londonDayRange("2026-10-19", "2026-10-25");
    expect(week.start.toISOString()).toBe("2026-10-18T23:00:00.000Z");
    expect(week.endExclusive.toISOString()).toBe("2026-10-26T00:00:00.000Z");
    expect(new Date("2026-10-25T23:30:00Z") < week.endExclusive).toBe(true); // 23:30 GMT on the 25th
  });

  it("shows the London time of day beside a row", () => {
    expect(londonTime(new Date("2026-08-28T13:05:00Z"))).toBe("14:05"); // BST
    expect(londonTime(new Date("2026-02-18T13:05:00Z"))).toBe("13:05"); // GMT
  });

  it("names today and yesterday, and dates every other day", () => {
    const now = new Date("2026-08-28T09:00:00Z");
    expect(dayHeading(new Date("2026-08-28T08:00:00Z"), now)).toBe("Today · Fri 28 Aug 2026");
    expect(dayHeading(new Date("2026-08-27T08:00:00Z"), now)).toBe("Yesterday · Thu 27 Aug 2026");
    expect(dayHeading(new Date("2026-08-21T08:00:00Z"), now)).toBe("Fri 21 Aug 2026");
  });

  it("gets yesterday right across a month end and across the clocks going back", () => {
    // Calendar arithmetic, not minus-24-hours: 26 Oct 2026 is a 25-hour day.
    expect(dayHeading(new Date("2026-07-31T12:00:00Z"), new Date("2026-08-01T12:00:00Z"))).toBe("Yesterday · Fri 31 Jul 2026");
    expect(dayHeading(new Date("2026-10-25T12:00:00Z"), new Date("2026-10-26T12:00:00Z"))).toBe("Yesterday · Sun 25 Oct 2026");
  });
});

// The saved card, in the Society's words. Stripe hands back a lower-case token
// and two numbers; both the account page's payment line and the expiring-card
// email read them through these, so a member sees one wording in both places.
describe("card formatters", () => {
  it("titles the brands Stripe sends as tokens", () => {
    expect(cardBrandLabel("visa")).toBe("Visa");
    expect(cardBrandLabel("mastercard")).toBe("Mastercard");
    expect(cardBrandLabel("american_express")).toBe("American Express");
    expect(cardBrandLabel("union_pay")).toBe("UnionPay");
  });

  it("makes a readable label out of a brand nobody has mapped yet", () => {
    // Stripe's own words for `card.brand`: the list "may contain more values in
    // the future". A token that arrives after this map was written must still
    // read as a card the member recognises, not as a placeholder.
    expect(cardBrandLabel("some_new_network")).toBe("Some New Network");
  });

  it("falls back to a plain noun when there is no brand at all", () => {
    expect(cardBrandLabel(null)).toBe("Card");
    expect(cardBrandLabel("")).toBe("Card");
  });

  it("names a card in prose, and refuses to when there is nothing to name", () => {
    expect(cardLabel("visa", "4242")).toBe("Visa ending 4242");
    // Null rather than "Card ending" — the caller drops the clause instead of
    // printing a label with nothing after it.
    expect(cardLabel("visa", null)).toBeNull();
  });

  it("writes an expiry as the month it runs out in", () => {
    // `exp_month` is 1-based on the wire; December is the one that catches an
    // off-by-one, because it would roll into the next year.
    expect(cardExpiryLabel(10, 2027)).toBe("October 2027");
    expect(cardExpiryLabel(1, 2028)).toBe("January 2028");
    expect(cardExpiryLabel(12, 2027)).toBe("December 2027");
  });
});
