import { describe, expect, it } from "vitest";

import { COUNTED_ENQUIRY_OUTCOMES } from "../../src/lib/directory-stats.js";
import { shouldCountListingUsage } from "../../src/services/directory-stats.js";

// The counting rules behind the directory figures (docs/directory-stats.md).
// The member is being shown these numbers as evidence that being listed does
// something for them, so every rule that decides whether a hit counts is worth
// a test of its own.

const CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const MEMBER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";

describe("who gets counted", () => {
  it("counts a signed-out visitor in a real browser", () => {
    expect(shouldCountListingUsage(null, CHROME)).toBe(true);
  });

  it("counts an ordinary member browsing somebody else's listing", () => {
    expect(shouldCountListingUsage({ id: OTHER_ID, role: "member" }, CHROME, MEMBER_ID)).toBe(true);
  });

  it("🛑 does NOT count a member looking at their OWN listing", () => {
    // The account page links straight to the public listing, so without this a
    // quiet listing's view count would be mostly its owner checking it — and
    // the figure would be evidence of nothing.
    expect(shouldCountListingUsage({ id: MEMBER_ID, role: "member" }, CHROME, MEMBER_ID)).toBe(false);
  });

  it("does not count staff", () => {
    expect(shouldCountListingUsage({ id: OTHER_ID, role: "superadmin" }, CHROME, MEMBER_ID)).toBe(false);
    expect(shouldCountListingUsage({ id: OTHER_ID, role: "registration_admin" }, CHROME)).toBe(false);
  });

  it("does not count bots, and reuses the journal's list rather than a second one", () => {
    expect(shouldCountListingUsage(null, "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)")).toBe(false);
    expect(shouldCountListingUsage(null, "HeadlessChrome/126.0.0.0")).toBe(false);
    expect(shouldCountListingUsage(null, null)).toBe(false);
  });
});

describe("the enquiry rule", () => {
  it("🛑 counts delivered enquiries only", () => {
    // `email_dormant` is an enquiry the relay accepted while SES was switched
    // off. Nobody received it, so telling a member they did would be a number
    // inflated by messages that never left the building.
    expect([...COUNTED_ENQUIRY_OUTCOMES]).toEqual(["sent"]);
    expect(COUNTED_ENQUIRY_OUTCOMES).not.toContain("email_dormant");
  });
});
