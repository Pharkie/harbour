import { describe, expect, it } from "vitest";

import { createDonationCheckout } from "../../src/services/donations.js";

const urls = { successUrl: "https://x/ok", cancelUrl: "https://x/back" };

// Amount validation runs BEFORE any DB / Stripe call, so these assertions hold
// regardless of whether Stripe is configured. In the test env it isn't, so a
// valid amount falls through to the honest "not_configured" fallback rather than
// hitting the network — exactly the dormant-safe behaviour the page relies on.
describe("createDonationCheckout — amount guard", () => {
  it("rejects amounts under £1, non-numbers and the over-cap", async () => {
    for (const pennies of [0, 99, -500, NaN, 1_000_001]) {
      const r = await createDonationCheckout(null, { amountPennies: pennies }, urls);
      expect(r).toEqual({ ok: false, reason: "invalid_amount" });
    }
  });

  it("accepts a valid amount, then defers to Stripe config (dormant → not_configured)", async () => {
    const r = await createDonationCheckout(null, { amountPennies: 2500 }, urls);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("not_configured");
  });
});
