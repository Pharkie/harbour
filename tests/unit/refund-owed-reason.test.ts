import { describe, expect, it } from "vitest";

import { refundOwedReason } from "../../src/lib/event-money.js";

const FAILED = "Refund FAILED — needs manual attention in Stripe. ";

describe("refundOwedReason", () => {
  it("gives Stripe's reason without the ids nobody in the office can use", () => {
    expect(refundOwedReason(`${FAILED}Charge ch_3Abc123 has already been refunded.`)).toBe("Refund failed: Charge has already been refunded.");
    expect(refundOwedReason(`${FAILED}No such payment_intent: 'pi_123'`)).toBe("The refund failed in Stripe.");
    expect(refundOwedReason(`${FAILED}Invalid API Key provided: sk_live_****abcd`)).toBe("The refund failed in Stripe.");
    expect(refundOwedReason(`${FAILED}Failed query: update "contributions" set ...`)).toBe("The refund failed in Stripe.");
  });

  it("never shows words a person typed", () => {
    expect(refundOwedReason("Event cancelled: Maya is in hospital")).toBeNull();
    expect(refundOwedReason("Refund owed")).toBeNull();
  });
});
