import { describe, expect, it } from "vitest";

import { FILING_BUCKETS, FILING_LABEL, filingBucketOf, passesFilingFilter } from "../../src/lib/filing.js";

// The People screen's filing axis (design Rev B §33, §37-38).
//
// This lives in lib/ rather than inside PeopleList precisely so it can be tested:
// "archived is hidden by default" is a rule about who staff can SEE, and a rule
// like that going quietly wrong is invisible — the list simply looks shorter.

describe("filingBucketOf", () => {
  it("reads BOTH axes, not one", () => {
    // Membership status and filing state answer different questions. Somebody
    // who lapsed last week is a former member today and is not archived until
    // years later; collapsing them erases the gap the auto-archive job fills.
    expect(filingBucketOf({ membershipStatus: "Active" })).toBe("Current");
    expect(filingBucketOf({ membershipStatus: "Pending" })).toBe("Current");
    expect(filingBucketOf({ membershipStatus: "Former member" })).toBe("Lapsed");
    expect(filingBucketOf({ membershipStatus: "Former member", filingState: "archived" })).toBe("Archived");
  });

  it("lets ARCHIVED win over the membership status, whatever it says", () => {
    // An archived record is archived even if its membership somehow still reads
    // active — the filing decision is the one that governs what staff see.
    expect(filingBucketOf({ membershipStatus: "Active", filingState: "archived" })).toBe("Archived");
  });

  it("claims nobody who holds no membership", () => {
    // Event attendees and contacts are not on this axis at all. A facet that
    // swept them into the former-member bucket (token "Lapsed") would invent
    // hundreds of ex-members.
    expect(filingBucketOf({ membershipStatus: "Event attendee" })).toBeNull();
    expect(filingBucketOf({ membershipStatus: "Non-member" })).toBeNull();
    expect(filingBucketOf({ membershipStatus: "Event attendee", filingState: "contact" })).toBeNull();
  });
});

describe("passesFilingFilter", () => {
  it("HIDES archived by default, and shows everything else", () => {
    expect(passesFilingFilter("Archived", [])).toBe(false);
    expect(passesFilingFilter("Current", [])).toBe(true);
    expect(passesFilingFilter("Lapsed", [])).toBe(true);
    // Attendees and contacts have no bucket and must still appear — People is
    // not a members-only list.
    expect(passesFilingFilter(null, [])).toBe(true);
  });

  it("shows an archived record with an OPEN ERASURE REQUEST, default or not", () => {
    // Where two design rules collide: logging a request archives the record
    // (§30), and archived is hidden (§29) — so the due chip would never appear
    // on the screen it was specified for. An open request is an obligation with
    // a statutory clock, not finished filing.
    expect(passesFilingFilter("Archived", [], true)).toBe(true);
  });

  it("an explicit tick filters normally — the override is only on the default", () => {
    expect(passesFilingFilter("Archived", ["Archived"])).toBe(true);
    expect(passesFilingFilter("Current", ["Archived"])).toBe(false);
    // Asking for exactly "Lapsed" must not smuggle in archived records just
    // because they have an open request.
    expect(passesFilingFilter("Archived", ["Lapsed"], true)).toBe(false);
  });

  it("excludes the bucketless when any option is ticked", () => {
    // Ticking "Current" is a question about memberships; an event attendee is
    // not an answer to it.
    expect(passesFilingFilter(null, ["Current"])).toBe(false);
  });

  it("offers exactly three buckets", () => {
    // These are STORED TOKENS — saved_views.filter holds them as jsonb, so a
    // rename here is a data migration, not an edit. What staff read comes from
    // FILING_LABEL; the two deliberately differ for the middle bucket.
    expect(FILING_BUCKETS).toEqual(["Current", "Lapsed", "Archived"]);
    expect(FILING_BUCKETS.map((b) => FILING_LABEL[b])).toEqual(["Current", "Former member", "Archived"]);
  });
});
