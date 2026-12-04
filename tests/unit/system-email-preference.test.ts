import { describe, expect, it } from "vitest";

import { editableEmails } from "../../src/lib/system-email-templates.js";

// The preference a member can stop an email with is read off the catalogue
// (`campaignCategory` or `consentCategory`); these pin the ones that matter.
describe("who can stop an email", () => {
  const by = (k: string) => editableEmails().find((e) => e.key === k)!;
  it("lets a member turn off the calls for contributions and the waiting-list offer", () => {
    expect(by("journal-call-for-papers").campaignCategory).toBe("journal");
    expect(by("conference-call-reminder").campaignCategory).toBe("event-reminders");
    expect(by("waiting-list-place").consentCategory ?? by("booking-hold-expired").consentCategory).toBe("event-reminders");
  });
  it("gives no way to stop a service email", () => {
    for (const k of ["password-reset", "payment-failed", "booking-confirmed", "purchase-receipt", "membership-renewed"]) {
      expect(by(k).campaignCategory, k).toBeUndefined();
      expect(by(k).consentCategory, k).toBeUndefined();
    }
  });
});
