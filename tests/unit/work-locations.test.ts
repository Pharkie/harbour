import { describe, expect, it } from "vitest";

import {
  canListInDirectory,
  directoryBlockReason,
  isPlaceable,
  isStorablePostcode,
  outwardCode,
  practiceLine,
  publishedAddressCount,
  removeWouldUnlist,
} from "../../src/lib/work-locations.js";

describe("directory placement rules", () => {
  it("counts home only when there is actually a postcode to place them by", () => {
    expect(publishedAddressCount({ useHome: true, hasHomeLocation: true, workLocationCount: 0 })).toBe(1);
    // Intent without an address is the broken state this rule exists to stop.
    expect(publishedAddressCount({ useHome: true, hasHomeLocation: false, workLocationCount: 0 })).toBe(0);
  });

  it("adds work locations to home when both are published", () => {
    expect(publishedAddressCount({ useHome: true, hasHomeLocation: true, workLocationCount: 3 })).toBe(4);
    expect(publishedAddressCount({ useHome: false, hasHomeLocation: true, workLocationCount: 2 })).toBe(2);
  });

  it("refuses a listing with nowhere to be", () => {
    expect(canListInDirectory({ useHome: false, hasHomeLocation: true, workLocationCount: 0 })).toBe(false);
    expect(canListInDirectory({ useHome: true, hasHomeLocation: false, workLocationCount: 0 })).toBe(false);
    expect(canListInDirectory({ useHome: false, hasHomeLocation: false, workLocationCount: 1 })).toBe(true);
  });

  it("says which of the two fixes applies", () => {
    // Wants to use home but has no postcode: the fix is the postcode — or the
    // town, which is the half an international member can actually act on
    // (isPlaceable, docs/conventions.md). Both are named.
    expect(directoryBlockReason({ useHome: true, hasHomeLocation: false, workLocationCount: 0 })).toMatch(/postcode or town/);
    // Has a postcode but has switched home off: the fix is another practice location.
    expect(directoryBlockReason({ useHome: false, hasHomeLocation: true, workLocationCount: 0 })).toMatch(/practice location/);
    expect(directoryBlockReason({ useHome: true, hasHomeLocation: true, workLocationCount: 0 })).toBeNull();
  });
});

/**
 * THE INVARIANT'S OTHER CONTROL.
 *
 * 🛑 ONE RULE, TWO CONTROLS. The home toggle is a lock, and Remove has to be
 * one too: a listed member whose home address is not published, with one work
 * address, must not be able to press Remove only to get a red banner telling
 * them to undo it. This is the predicate that moves the rule into the control,
 * and it has to agree exactly with `removeWorkLocation`'s own guard or the
 * button and the server disagree about who may press it.
 */
describe("removeWouldUnlist — when Remove is inert", () => {
  const listed = { optedIn: true, useHome: false, hasHomeLocation: true, workLocationCount: 1 };

  it("🛑 locks the last thing placing a listed member", () => {
    expect(removeWouldUnlist(listed)).toBe(true);
  });

  it("does not lock while the home address is published as well", () => {
    expect(removeWouldUnlist({ ...listed, useHome: true })).toBe(false);
  });

  it("does not lock while another work address remains", () => {
    expect(removeWouldUnlist({ ...listed, workLocationCount: 2 })).toBe(false);
  });

  it("🛑 never locks an UNLISTED member, who may tidy down to none", () => {
    // `removeWorkLocation` allows it, so locking the control would be a dead end
    // of its own.
    expect(removeWouldUnlist({ ...listed, optedIn: false })).toBe(false);
  });

  it("🛑 counts a ticked-but-unplaceable home address as no address", () => {
    // The same arithmetic `publishedAddressCount` uses: intent with nothing to
    // place them by publishes nothing, so this work address really is the only
    // one. Reading `useHome` alone would unlock a button that then refused.
    expect(removeWouldUnlist({ ...listed, useHome: true, hasHomeLocation: false })).toBe(true);
  });
});

describe("outwardCode — what the public profile is allowed to show", () => {
  it("keeps the district and drops the half that names a doorstep", () => {
    // The inward code (the last three) narrows to roughly fifteen addresses.
    expect(outwardCode("N5 1CK")).toBe("N5");
    expect(outwardCode("SW1A 1AA")).toBe("SW1A");
    expect(outwardCode("CB23 6CK")).toBe("CB23");
  });

  it("works whether or not the stored postcode carries its space", () => {
    expect(outwardCode("n51ck")).toBe("N5");
    expect(outwardCode("  sw1a  1aa ")).toBe("SW1A");
  });

  it("leaves a district alone when that is all there is", () => {
    expect(outwardCode("N5")).toBe("N5");
    expect(outwardCode("sw1a")).toBe("SW1A");
  });

  it("returns null rather than a guess for anything that isn't a postcode", () => {
    expect(outwardCode("")).toBeNull();
    expect(outwardCode(null)).toBeNull();
    expect(outwardCode(undefined)).toBeNull();
    expect(outwardCode("not a postcode")).toBeNull();
    expect(outwardCode("12345")).toBeNull(); // a US ZIP is not a UK district
  });

  it("never returns a string containing the inward code", () => {
    for (const pc of ["N5 1CK", "SW1A 1AA", "EH1 2CK", "NE47 0CC"]) {
      const out = outwardCode(pc)!;
      const inward = pc.replace(/\s+/g, "").slice(-3);
      expect(out).not.toContain(inward);
    }
  });
});

describe("practiceLine — how a practice address reads", () => {
  it("joins the name the member gave it to the town", () => {
    expect(practiceLine("Consulting room", "Clapham")).toBe("Consulting room · Clapham");
  });

  it("doesn't say the town twice when the name already contains it", () => {
    expect(practiceLine("Clapham practice", "Clapham")).toBe("Clapham practice");
    expect(practiceLine("CLAPHAM ROOMS", "clapham")).toBe("CLAPHAM ROOMS");
  });

  it("falls back to whichever one exists", () => {
    expect(practiceLine("", "Hammersmith")).toBe("Hammersmith");
    expect(practiceLine("Consulting room", "")).toBe("Consulting room");
    expect(practiceLine(null, null)).toBe("");
  });
});

// THE ADDRESS RULE. Every address in the system — the member's home address and
// each practice location, on the member's own pages and in the admin — is usable
// if it has a UK postcode OR a town. The Society is not a UK-only organisation,
// and a required postcode makes the platform behave as though it were:
// 33 of the 174 listed members have no UK postcode.
//
// This is the check for the rule. If a new address form appears that insists on a
// postcode, it is wrong, and it should be routed through isPlaceable rather than
// re-implementing the condition.
describe("isPlaceable — the address rule", () => {
  it("accepts a UK postcode alone", () => {
    expect(isPlaceable({ postcode: "N5 1CC" })).toBe(true);
    expect(isPlaceable({ postcode: "N5 1CC", town: null })).toBe(true);
  });

  it("accepts a town alone — an address outside the UK", () => {
    expect(isPlaceable({ town: "Athens" })).toBe(true);
    expect(isPlaceable({ postcode: null, town: "Aversa" })).toBe(true);
  });

  it("rejects an address with neither", () => {
    expect(isPlaceable({})).toBe(false);
    expect(isPlaceable({ postcode: null, town: null })).toBe(false);
    expect(isPlaceable({ postcode: undefined, town: undefined })).toBe(false);
  });

  it("treats whitespace as absent, so a spacebar can't satisfy the rule", () => {
    expect(isPlaceable({ postcode: "   ", town: "  " })).toBe(false);
    expect(isPlaceable({ postcode: "   ", town: " Athens " })).toBe(true);
  });
});

describe("isStorablePostcode — what the postcode column is allowed to hold", () => {
  // The districts are real values off the live record (prod): the WordPress
  // import wrote outward codes and every postcode the Society holds is one, so
  // a validator that takes full postcodes only rejects the entire member
  // table. See also tests/integration/account-postcode.integration.test.ts.
  it("accepts the outward codes the import actually wrote", () => {
    for (const pc of ["N5", "M1", "SW4", "SW19", "EX1", "B1"]) expect(isStorablePostcode(pc), pc).toBe(true);
  });

  it("accepts a full postcode, with or without its space", () => {
    for (const pc of ["N5 2CV", "N52CV", "SW1A 1AA", "sw1a 1aa"]) expect(isStorablePostcode(pc), pc).toBe(true);
  });

  it("still rejects what is not a postcode", () => {
    for (const v of ["", "   ", "not a postcode", "217 Example Road", "75001", "N5 2CVX"]) {
      expect(isStorablePostcode(v), v).toBe(false);
    }
  });

  // The pair that matters: whatever shape goes in, only the district comes out.
  it("never lets more than the district reach the public side", () => {
    expect(outwardCode("N5 2CV")).toBe("N5");
    expect(outwardCode("N5")).toBe("N5");
  });
});
