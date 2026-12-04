import { describe, expect, it } from "vitest";

import { priceLine } from "../../src/lib/format.js";
import { deriveFromTiers } from "../../src/services/events.js";

// HEADLINE THE STANDARD RATE, NOT THE CONCESSION. The Society's conference sells
// three tiers — Member £65, Standard £95, Student/unwaged £45. Taking the
// cheapest tier per audience would make the headline pair (£45 public, £65
// member), so the PUBLIC conference page would render
//
//     Book — £45 / £65 members
//     Members attend at the reduced rate.
//
// telling prospective members they pay £20 more, directly under a promise of the
// opposite. The £45 is real, but it is a restricted rate: not what the public
// pays, which is £95.
//
// The tier figures below are the Society conference's own (src/db/seed.ts, and the
// shape the office enters for a real conference) rather than round numbers
// invented here — one side of the assertion has to come from the artefact.
describe("headline event price", () => {
  const CONFERENCE = [
    { pricePennies: 6500, audience: "members" as const, concession: false },
    { pricePennies: 9500, audience: "public" as const, concession: false },
    { pricePennies: 4500, audience: "public" as const, concession: true },
  ];

  it("headlines the standard rate, not the concession", () => {
    const d = deriveFromTiers(CONFERENCE);
    expect(d.publicPricePennies, "the price an ordinary member of the public pays").toBe(9500);
    expect(d.memberPricePennies).toBe(6500);
    expect(priceLine(d.memberPricePennies, d.publicPricePennies)).toBe("£95 / £65 members");
  });

  it("without the flag the same tiers invert", () => {
    // Pinning the cheapest-tier behaviour as the thing being prevented, so this
    // file fails if `concession` ever stops being read: drop the flags and the
    // cheapest public tier wins.
    const unflagged = CONFERENCE.map((t) => ({ ...t, concession: false }));
    const d = deriveFromTiers(unflagged);
    expect(d.publicPricePennies).toBe(4500);
    // priceLine's own guard catches it even then — belt and braces, since either
    // guard alone would leave a wrong page if the other went.
    expect(priceLine(d.memberPricePennies, d.publicPricePennies)).toBe("From £45");
  });

  it("falls back to the concession when EVERY public tier is restricted", () => {
    // A bursary-only event has no unrestricted public price. Returning null here
    // would make it read as members-only, which is a different (and wrong) claim.
    const d = deriveFromTiers([
      { pricePennies: 6500, audience: "members" as const, concession: false },
      { pricePennies: 4500, audience: "public" as const, concession: true },
    ]);
    expect(d.publicPricePennies).toBe(4500);
    expect(d.memberOnly, "there IS a public tier, restricted or not").toBe(false);
  });

  it("a members-only event is still members-only", () => {
    const d = deriveFromTiers([{ pricePennies: 0, audience: "members" as const, concession: false }]);
    expect(d.memberOnly).toBe(true);
    expect(d.publicPricePennies).toBeNull();
  });

  it("an ordinary two-tier event is untouched", () => {
    // Standard plus Member is the shape of nearly every event, so this is the
    // case that must not move.
    const d = deriveFromTiers([
      { pricePennies: 1200, audience: "members" as const, concession: false },
      { pricePennies: 1800, audience: "public" as const, concession: false },
    ]);
    expect(priceLine(d.memberPricePennies, d.publicPricePennies)).toBe("£18 / £12 members");
  });
});
