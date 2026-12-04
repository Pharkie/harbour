import { describe, expect, it } from "vitest";

import { bookableTiers, viewerPrice } from "../../src/lib/event-price.js";
import { earlyRateNudge, saleEndTag } from "../../src/lib/event-sale-end.js";
import { normaliseSaleEnd, saleLastDay, saleOver, weeksBeforeEvent } from "../../src/lib/event-tiers.js";
import { londonDayKey } from "../../src/lib/format.js";
import { deriveFromTiers } from "../../src/services/events.js";

// AN EARLY RATE: a ticket type may stop being sold on a day, or N weeks
// before the event, and the public is told when. These pin the resolution,
// the words, and what an ended type does to the prices quoted.

type T = { label: string; pricePennies: number; audience: "public" | "members"; concession?: boolean; onSaleUntil?: string | null };

describe("when a type stops being sold", () => {
  it("a fixed day is its own last day", () => {
    expect(saleLastDay({ saleEndsOn: "2026-10-01" }, "2026-11-07")).toBe("2026-10-01");
  });

  it("counts weeks back from the event's LONDON day, across the clocks going back", () => {
    // A 10:00 GMT Saturday; two weeks earlier is a BST Saturday. The day, not
    // the instant: 14 × 24 hours back from 10:00 would close it at 10:00.
    const eventDay = londonDayKey(new Date("2026-11-07T10:00:00Z"));
    expect(saleLastDay({ saleEndsWeeksBefore: 2 }, eventDay)).toBe("2026-10-24");
    expect(saleLastDay({ saleEndsWeeksBefore: 1 }, "2027-04-03")).toBe("2027-03-27");
  });

  it("an event late in the London evening counts from the London day, not the UTC one", () => {
    // 23:30 BST on 1 Oct is 22:30 UTC the same day; 00:30 BST on 2 Oct is still
    // 1 Oct in UTC. The London day decides.
    expect(saleLastDay({ saleEndsWeeksBefore: 1 }, londonDayKey(new Date("2026-10-01T23:30:00Z")))).toBe("2026-09-25");
  });

  it("no end is null, and never over", () => {
    expect(saleLastDay({}, "2026-11-07")).toBeNull();
    expect(saleOver({ onSaleUntil: null }, "2099-01-01")).toBe(false);
  });

  it("the last day counts: over only once it has gone", () => {
    expect(saleOver({ onSaleUntil: "2026-10-01" }, "2026-10-01")).toBe(false);
    expect(saleOver({ onSaleUntil: "2026-10-01" }, "2026-10-02")).toBe(true);
  });

  it("restates a fixed day as the nearest whole weeks before the event, for a copy", () => {
    // A copied event's early rate follows the copy's date.
    expect(weeksBeforeEvent("2026-09-12", "2026-11-07")).toBe(8);
    // 67 days is nine and a half weeks: the nearest whole week.
    expect(weeksBeforeEvent("2026-09-01", "2026-11-07")).toBe(10);
    // Kept to what the form takes: a day under a week before is one week, and
    // more than a year is the year.
    expect(weeksBeforeEvent("2026-11-05", "2026-11-07")).toBe(1);
    expect(weeksBeforeEvent("2025-01-01", "2026-11-07")).toBe(52);
    expect(weeksBeforeEvent("2026-02-30", "2026-11-07")).toBeNull();
  });

  it("holds one shape: a real day, or whole weeks from 1 to 52, never both", () => {
    expect(normaliseSaleEnd({ saleEndsOn: "2026-10-01", saleEndsWeeksBefore: 4 })).toEqual({ saleEndsOn: "2026-10-01", saleEndsWeeksBefore: null });
    expect(normaliseSaleEnd({ saleEndsWeeksBefore: "4" })).toEqual({ saleEndsOn: null, saleEndsWeeksBefore: 4 });
    expect(normaliseSaleEnd({ saleEndsOn: "2026-02-30" })).toEqual({ saleEndsOn: null, saleEndsWeeksBefore: null });
    for (const w of [0, -1, 2.5, 53, ""]) expect(normaliseSaleEnd({ saleEndsWeeksBefore: w }).saleEndsWeeksBefore).toBeNull();
  });
});

describe("the early-rate line", () => {
  const CONF: T[] = [
    { label: "Super early bird", pricePennies: 7000, audience: "public", onSaleUntil: "2026-08-31" },
    { label: "Early bird", pricePennies: 8000, audience: "public", onSaleUntil: "2026-10-01" },
    { label: "Standard", pricePennies: 9500, audience: "public" },
    { label: "Member early bird", pricePennies: 5500, audience: "members", onSaleUntil: "2026-09-15" },
    { label: "Member", pricePennies: 6500, audience: "members" },
    { label: "Student early bird", pricePennies: 3500, audience: "public", concession: true, onSaleUntil: "2026-09-01" },
  ];

  it("names the soonest-ending type the reader can still book, by its own label", () => {
    expect(earlyRateNudge(CONF, false, "2026-08-20")).toBe("Super early bird ends 31 August");
    expect(earlyRateNudge(CONF, false, "2026-09-10")).toBe("Early bird ends 1 October");
  });

  it("gives a member their own rate's end, never a public rate's or a concession's", () => {
    expect(earlyRateNudge(CONF, true, "2026-08-20")).toBe("Member early bird ends 15 September");
    expect(earlyRateNudge(CONF, true, "2026-09-20"), "no members' rate with an end is left").toBeNull();
  });

  it("says nothing once every end has gone, or where none was set", () => {
    expect(earlyRateNudge(CONF, false, "2026-10-02")).toBeNull();
    expect(earlyRateNudge([{ label: "Standard", pricePennies: 2000, audience: "public" }], false, "2026-10-02")).toBeNull();
  });

  it("the Tickets tab says until when, then Ended", () => {
    expect(saleEndTag({ onSaleUntil: "2026-10-01" }, "2026-10-01")).toBe("Until 1 Oct");
    expect(saleEndTag({ onSaleUntil: "2026-10-01" }, "2026-10-02")).toBe("Ended");
    expect(saleEndTag({ onSaleUntil: null }, "2026-10-02")).toBeNull();
  });
});

describe("an ended type is nobody's", () => {
  const T2: T[] = [
    { label: "Early bird", pricePennies: 8000, audience: "public", onSaleUntil: "2026-10-01" },
    { label: "Standard", pricePennies: 9500, audience: "public" },
    { label: "Member early bird", pricePennies: 5500, audience: "members", onSaleUntil: "2026-10-01" },
  ];

  it("is quoted while on sale and not after", () => {
    expect(viewerPrice(T2, false, "2026-10-01").line).toBe("From £80");
    expect(viewerPrice(T2, false, "2026-10-02").line).toBe("£95");
  });

  it("leaves a member the rate that is left when their own early rate has gone", () => {
    // While it is on sale the member books the members' rate and not Standard.
    expect(bookableTiers(T2, true, "2026-10-01").map((t) => t.label)).toEqual(["Member early bird"]);
    // After, the event has no members' rate at all, so Standard is theirs:
    // refusing it would leave a member unable to book an open event.
    expect(bookableTiers(T2, true, "2026-10-02").map((t) => t.label)).toEqual(["Standard"]);
  });

  it("keeps the stored headline on the rate that lasts", () => {
    const h = deriveFromTiers([
      { pricePennies: 8000, audience: "public", saleEndsWeeksBefore: 4 },
      { pricePennies: 9500, audience: "public" },
      { pricePennies: 5500, audience: "members", saleEndsOn: "2026-10-01" },
      { pricePennies: 6500, audience: "members" },
    ]);
    expect(h).toMatchObject({ publicPricePennies: 9500, memberPricePennies: 6500 });
    // An audience with nothing BUT an early rate still has a price.
    expect(deriveFromTiers([{ pricePennies: 5500, audience: "members", saleEndsOn: "2026-10-01" }, { pricePennies: 9500, audience: "public" }]).memberPricePennies).toBe(5500);
  });
});
