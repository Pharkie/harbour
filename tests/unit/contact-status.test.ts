import { describe, expect, it } from "vitest";

import { contactStatusMessage } from "../../src/lib/contact-status.js";

// The banner /contact (and the "Send us a message" block) shows after a submit.

const OFFICE = "hello@example.org";

describe("the contact banner", () => {
  it("names the office address from the setting when a send fails", () => {
    const banner = contactStatusMessage("error", { officeEmail: OFFICE });
    expect(banner?.ok).toBe(false);
    expect(banner?.text).toContain(`email ${OFFICE} directly`);
  });

  it("asks for the missing fields when the submit was invalid", () => {
    expect(contactStatusMessage("invalid", { officeEmail: OFFICE })?.ok).toBe(false);
  });

  it("shows nothing at all without a status, or for one nobody sends", () => {
    expect(contactStatusMessage(null, { officeEmail: OFFICE })).toBeNull();
    expect(contactStatusMessage("something-else", { officeEmail: OFFICE })).toBeNull();
  });
});
