import { describe, expect, it } from "vitest";

import { directoryListingFact, freeTierFact, membershipPageAbsence, tierMembersFact } from "../../src/lib/membership-tiers.js";

/**
 * The bare facts the tiers screen states, and the states that produce them.
 *
 * 🛑 EACH ONE NAMES SOMETHING INVISIBLE THAT THE SCREEN WOULD OTHERWISE BE
 * SILENT OR WRONG ABOUT. A tier at £0 would say "Public" under Joinable and
 * refuse every join; a count of listings saying "32 members … have their
 * listing switched on" under an UNTICKED Find a therapist box reads as a claim
 * about the directory, the opposite of what the screen is doing; and the tier
 * dialog would say nothing at all about the people on a tier while Stripe is
 * dormant, which is every day of the beta.
 *
 * Pure functions, so the WORDS are pinned rather than screenshotted.
 */

const featured = (over: Partial<Parameters<typeof freeTierFact>[0] & { featuredOnMembershipPage: boolean }> = {}) => ({
  active: true,
  publicJoinable: true,
  archivedAt: null,
  billingInterval: "year" as string | null,
  featuredOnMembershipPage: true,
  pricePennies: 5000,
  ...over,
});

describe("a tier anyone may join that costs nothing", () => {
  it("says nobody can join it, and why", () => {
    expect(freeTierFact(featured({ pricePennies: 0 }))).toBe("Nobody can join this tier — it costs nothing.");
  });

  it("says nothing about an ordinary tier", () => {
    expect(freeTierFact(featured())).toBeNull();
  });

  it("says it about an UNFEATURED £0 tier too — the refusal is about the tier, not the page", () => {
    // 🛑 O10. Featuring decides whether /membership draws a card; it decides
    // nothing about `/join?tier=…`, which refuses either way. Keyed on
    // `tierIsOnMembershipPage`, this row said nothing while its own Joinable
    // column read "Public".
    expect(freeTierFact(featured({ pricePennies: 0, featuredOnMembershipPage: false }))).toBe("Nobody can join this tier — it costs nothing.");
  });

  it("leaves the granted tier alone — it is not joinable, and costing nothing is the point of it", () => {
    // Life has no billing interval, so its row reads "Office" rather than
    // "Public" and there is no refusal to explain. `membershipPageAbsence` is
    // the sentence for a FEATURED Life; an unfeatured one needs none.
    const life = featured({ pricePennies: 0, billingInterval: null });
    expect(freeTierFact(life)).toBeNull();
    expect(membershipPageAbsence(life)).toBe("Not on the Membership page — granted, not sold.");
  });

  it("says nothing about an archived or off-sale tier — neither takes a join at any price", () => {
    expect(freeTierFact(featured({ pricePennies: 0, archivedAt: "2026-01-01" }))).toBeNull();
    expect(freeTierFact(featured({ pricePennies: 0, publicJoinable: false }))).toBeNull();
    expect(freeTierFact(featured({ pricePennies: 0, active: false }))).toBeNull();
  });
});

describe("who is on a tier, and how many of them Stripe bills", () => {
  it("states both numbers in one sentence, whether or not payments are live", () => {
    // A tier can hold a thousand members and no subscriptions, so the sentence
    // carries both numbers.
    expect(tierMembersFact(404, 0)).toBe("404 members are on this tier; none has a subscription yet.");
    expect(tierMembersFact(404, 12)).toBe("404 members are on this tier; 12 have a subscription.");
  });

  it("counts one person as one person on both halves", () => {
    expect(tierMembersFact(1, 0)).toBe("1 member is on this tier; none has a subscription yet.");
    expect(tierMembersFact(1, 1)).toBe("1 member is on this tier; 1 has a subscription.");
  });

  it("says nothing about a tier nobody is on", () => {
    // "0 members are on this tier" is a sentence about nothing, and a tier
    // added a minute ago does not need telling that nobody has joined it.
    expect(tierMembersFact(0, 0)).toBeNull();
  });
});

describe("what Find a therapist currently means for the people on a tier", () => {
  it("states who is shown when the box is ticked", () => {
    expect(directoryListingFact(32, true)).toBe("32 members on this tier are shown in Find a therapist.");
    expect(directoryListingFact(1, true)).toBe("1 member on this tier is shown in Find a therapist.");
  });

  it("states that nobody is, when it is not", () => {
    // 🛑 SAY THAT NOBODY IS SHOWN. The count alone is a true sentence that
    // reads as the opposite of the unticked box beside it.
    expect(directoryListingFact(32, false)).toBe("32 members on this tier have a listing switched on — none is shown while this is off.");
    expect(directoryListingFact(1, false)).toBe("1 member on this tier has a listing switched on — it is not shown while this is off.");
  });

  it("says nothing at all at zero, either way", () => {
    // "0 members are shown" is a sentence about nothing.
    expect(directoryListingFact(0, true)).toBeNull();
    expect(directoryListingFact(0, false)).toBeNull();
  });
});
