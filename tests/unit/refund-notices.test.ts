import { describe, expect, it } from "vitest";

import { bookingCancelledNotice, eventCancelledNotice } from "../../src/lib/refund-notices.js";

// An unconfirmed refund must not read as failed: staff would refund it again.
describe("what staff read about the money after cancelling", () => {
  it("an unconfirmed booking refund asks them to check Stripe first", () => {
    expect(bookingCancelledNotice({ refunded: false, refundUnconfirmed: true })).toBe(
      "Cancelled. Stripe hasn’t confirmed the refund yet. Check the payment in Stripe before refunding it.",
    );
  });

  it("an event's unconfirmed refunds are counted apart from failed ones", () => {
    expect(eventCancelledNotice({ notified: 3, refunded: 1, refundFailures: 0, refundsUnconfirmed: 1 })).toBe(
      "Event cancelled. 3 attendees emailed, 1 refunded. Stripe hasn’t confirmed 1 refund yet. Check that payment in Stripe before refunding it.",
    );
    expect(eventCancelledNotice({ notified: 3, refunded: 0, refundsUnconfirmed: 2 })).toContain("hasn’t confirmed 2 refunds yet. Check those payments in Stripe before refunding them.");
  });
});
