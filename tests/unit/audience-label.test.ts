import { describe, expect, it } from "vitest";

import { audienceLabel } from "../../src/lib/audience-label.js";

// Every audience picker (composer, reminder to book, journal call) names its
// number as who can be emailed, since People counts the whole view; and tags a
// shared view as the People rail does, whichever picker it is in.
describe("audienceLabel", () => {
  it("says what the number counts, and tags a shared view only", () => {
    expect(audienceLabel({ name: "Active members", count: 1625, scope: "system" })).toBe("Active members (1,625 can be emailed)");
    expect(audienceLabel({ name: "Donors who aren't members", count: 1, scope: "shared" })).toBe("Donors who aren't members (1 can be emailed) · shared");
    expect(audienceLabel({ name: "My list", count: 3, scope: "personal" })).toBe("My list (3 can be emailed)");
  });
});
