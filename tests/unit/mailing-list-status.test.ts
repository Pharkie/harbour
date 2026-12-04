import { describe, expect, it } from "vitest";

import { SIGNUP_THANKS, signupStatus } from "../../src/lib/mailing-list-status.js";

// The band and the embed both read /api/subscribe's flags through this, so
// they cannot word the same answer two ways.
describe("signupStatus", () => {
  it("thanks the reader whatever happened to the address", () => {
    expect(signupStatus(new URLSearchParams("subscribed=1"))).toEqual({ subscribed: true, error: null });
    expect(SIGNUP_THANKS).toMatch(/check your email/);
  });

  it("says what was wrong, for each refusal the API sends back", () => {
    for (const reason of ["invalid_email", "name_required", "rate"]) {
      expect(signupStatus(new URLSearchParams(`subscribe=${reason}`)).error, reason).toBeTruthy();
    }
  });

  it("says nothing for a page with no flag, or a flag it does not know", () => {
    expect(signupStatus(new URLSearchParams(""))).toEqual({ subscribed: false, error: null });
    expect(signupStatus(new URLSearchParams("subscribe=nonsense"))).toEqual({ subscribed: false, error: null });
  });
});
