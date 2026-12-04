import { describe, expect, it } from "vitest";

import { asRefundPolicy, refundDeadline, refundEmailLine, refundLastDay, refundOpen, refundPanel, seatShareOf } from "../../src/lib/event-refund.js";
import { bookingTerms } from "../../src/lib/system-email-templates.js";

// The refund window is in LONDON calendar days and runs to the end of the day
// the panel and the email name: it must hold all that day, and across the
// clocks changing.
describe("an event's refund window", () => {
  // Mon 30 Mar 2026 10:00 BST (09:00Z); the clocks went forward on Sun 29 Mar.
  const startsAfterSpringChange = new Date("2026-03-30T09:00:00Z");
  // Mon 2 Nov 2026 10:00 GMT; the clocks went back on Sun 25 Oct.
  const startsAfterAutumnChange = new Date("2026-11-02T10:00:00Z");
  // Wed 25 Nov 2026 19:00 GMT.
  const winter = new Date("2026-11-25T19:00:00Z");

  it("is non-refundable unless the event says otherwise, and by default", () => {
    expect(asRefundPolicy(undefined)).toBe("none");
    expect(asRefundPolicy("anything else")).toBe("none");
    expect(refundDeadline(winter, "none")).toBeNull();
    expect(refundOpen(winter, "none", new Date("2026-01-01T00:00:00Z"))).toBe(false);
  });

  it("treats a value that is not a policy, or no start, as non-refundable rather than throwing", () => {
    expect(refundDeadline(winter, "whenever")).toBeNull();
    expect(refundDeadline(undefined, "until_7_days")).toBeNull();
    expect(refundDeadline(new Date(NaN), "until_7_days")).toBeNull();
  });

  it("stays open all of the day 7 days before, and closes at the London midnight after it", () => {
    expect(refundLastDay(winter, "until_7_days")).toBe("2026-11-18");
    expect(refundDeadline(winter, "until_7_days")!.toISOString()).toBe("2026-11-19T00:00:00.000Z");
    // Later in the day than the event's own start time: still open.
    expect(refundOpen(winter, "until_7_days", new Date("2026-11-18T23:59:59Z"))).toBe(true);
    expect(refundOpen(winter, "until_7_days", new Date("2026-11-19T00:00:00Z"))).toBe(false);
  });

  it("closes 30 days before", () => {
    expect(refundLastDay(winter, "until_30_days")).toBe("2026-10-26");
    expect(refundDeadline(winter, "until_30_days")!.toISOString()).toBe("2026-10-27T00:00:00.000Z");
    expect(refundOpen(winter, "until_30_days", new Date("2026-10-26T23:59:59Z"))).toBe(true);
    expect(refundOpen(winter, "until_30_days", new Date("2026-10-27T00:00:00Z"))).toBe(false);
  });

  it("counts calendar days in London across the spring clock change, not 168 hours", () => {
    // Midnight ending Mon 23 Mar is GMT (00:00Z on the 24th), though the event itself is BST.
    expect(refundDeadline(startsAfterSpringChange, "until_7_days")!.toISOString()).toBe("2026-03-24T00:00:00.000Z");
  });

  it("counts calendar days in London across the autumn clock change", () => {
    // Midnight ending Mon 26 Oct is GMT; the event is GMT too, but the days between hold 25 hours on the 25th.
    expect(refundLastDay(startsAfterAutumnChange, "until_7_days")).toBe("2026-10-26");
    expect(refundDeadline(startsAfterAutumnChange, "until_7_days")!.toISOString()).toBe("2026-10-27T00:00:00.000Z");
    // A summer deadline: midnight in London is 23:00Z the day before.
    expect(refundDeadline(new Date("2026-08-20T09:00:00Z"), "until_7_days")!.toISOString()).toBe("2026-08-13T23:00:00.000Z");
  });

  it("says the policy on the booking panel, with a way to ask for a reader who cannot cancel from an account", () => {
    const before = new Date("2026-11-01T00:00:00Z");
    expect(refundPanel(winter, "none", { now: before, selfCancel: true })).toEqual({ line: "Bookings are non-refundable.", askToCancel: false });
    expect(refundPanel(winter, "until_7_days", { now: before, selfCancel: true })).toEqual({ line: "Full refund if you cancel by 18 November 2026.", askToCancel: false });
    expect(refundPanel(winter, "until_7_days", { now: before, selfCancel: false })).toEqual({ line: "Full refund if you cancel by 18 November 2026.", askToCancel: true });
    // After the window: as any non-refundable event.
    expect(refundPanel(winter, "until_7_days", { now: new Date("2026-11-20T00:00:00Z"), selfCancel: false })).toEqual({ line: "Bookings are non-refundable.", askToCancel: false });
  });

  it("puts the event's own rule in the confirmation email, as at the send", () => {
    const before = new Date("2026-10-01T00:00:00Z");
    expect(refundEmailLine({ startsAt: winter, refundPolicy: "none", now: before })).toBe("If we cancel the event, we’ll refund your booking in full. Otherwise bookings are non-refundable.");
    expect(refundEmailLine({ startsAt: winter, refundPolicy: "until_30_days", now: before, selfCancel: true })).toBe(
      "Cancel from your account by 26 October 2026 for a full refund. If we cancel the event, we’ll refund your booking in full.",
    );
    expect(refundEmailLine({ startsAt: winter, refundPolicy: "until_30_days", now: before, selfCancel: false, contactUrl: "https://example.org/contact" })).toBe(
      "Full refund if you cancel by 26 October 2026. To cancel, write to us at https://example.org/contact. If we cancel the event, we’ll refund your booking in full.",
    );
    // Booked after the window closed: the non-refundable line, never a date already past.
    expect(refundEmailLine({ startsAt: winter, refundPolicy: "until_30_days", now: new Date("2026-11-20T00:00:00Z"), selfCancel: true })).toBe(
      "If we cancel the event, we’ll refund your booking in full. Otherwise bookings are non-refundable.",
    );
  });

  it("names the refund rule only for a paid place, and reads as non-refundable with no policy given", () => {
    expect(bookingTerms({ paid: false, personalLink: false, startsAt: winter, refundPolicy: "until_7_days" })).toBe("");
    expect(bookingTerms({ paid: true, personalLink: false, startsAt: winter, refundPolicy: "none" })).toMatch(/non-refundable/);
    // The shape PR 1651 calls it with: no start, no policy.
    expect(bookingTerms({ paid: true, personalLink: false })).toBe("If we cancel the event, we’ll refund your booking in full. Otherwise bookings are non-refundable.");
  });
});

describe("one place's share of a payment", () => {
  const seat = (id: string, pricePennies: number | null = null, cancelledAt: Date | null = null) => ({ id, pricePennies, cancelledAt });

  it("is the whole of what is left for a booking of one place, or the last of several", () => {
    expect(seatShareOf([seat("a")], "a", { amountPennies: 4500, compPlaces: 0 }).refundPennies).toBeUndefined();
    expect(seatShareOf([seat("a"), seat("b", null, new Date())], "a", { amountPennies: 9000, compPlaces: 0 })).toEqual({ refundPennies: undefined, nothingLeft: true });
  });

  it("is the place's own price, else the amount over the places paid for", () => {
    expect(seatShareOf([seat("a", 3000), seat("b", 6000)], "a", { amountPennies: 9000, compPlaces: 0 }).refundPennies).toBe(3000);
    expect(seatShareOf([seat("a"), seat("b")], "a", { amountPennies: 9000, compPlaces: 0 }).refundPennies).toBe(4500);
    // One of the two a committee member's free place: the paid one is the whole.
    expect(seatShareOf([seat("a"), seat("b")], "a", { amountPennies: 9000, compPlaces: 1 }).refundPennies).toBe(9000);
  });
});
