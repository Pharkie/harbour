import { describe, expect, it } from "vitest";

import { resolveAccessNeeds } from "../../src/lib/access-needs.js";

// The rules behind §85's two homes for a need. Pure functions, so
// these are the cheap place to pin the behaviour the screens depend on.

describe("resolveAccessNeeds", () => {
  it("uses the booking's answer when there is no record field", () => {
    expect(resolveAccessNeeds({ fromRecord: null, fromBooking: "Step-free access." })).toBe("Step-free access.");
  });

  it("lets the member's own record win — otherwise the venue gets the older answer", () => {
    expect(resolveAccessNeeds({ fromRecord: "Hearing loop.", fromBooking: "Step-free access." })).toBe("Hearing loop.");
  });

  it("treats whitespace as absent on both sides", () => {
    expect(resolveAccessNeeds({ fromRecord: "   ", fromBooking: "Large print." })).toBe("Large print.");
    expect(resolveAccessNeeds({ fromRecord: "  ", fromBooking: "  " })).toBeNull();
  });

  it("is null when nobody has said anything", () => {
    expect(resolveAccessNeeds({})).toBeNull();
  });
});

// 🛑 THERE IS NO `nameTheNeeds` to produce the band's summary line from the
// rows. `access_needs` is free text, so naming the needs means either a
// taxonomy (which §88 refused) or a guess, and a guess about somebody's
// disability printed in front of a venue only has to be wrong once: "cannot
// use stairs" is not "step-free access".
//
// The rule is general: never derive a display value from free text. Count it,
// filter on whether it is empty, or show it verbatim.
