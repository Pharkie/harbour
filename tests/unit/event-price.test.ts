import { describe, expect, it } from "vitest";

import { bookableTiers, membersOnlyTo, ticketPrice, viewerPrice, viewerPriceLine } from "../../src/lib/event-price.js";
import { deriveFromTiers } from "../../src/services/events.js";

// One event, two surfaces, one price.
//
// The homepage card and the event's own booking bar quote the same price.
// The event's two stored headline columns cannot: `deriveFromTiers` keeps the
// £9 student rate OUT of the public headline on purpose, so a concession can
// never be quoted as the standard rate, and there is nowhere in a pair of
// numbers to say "£18, or £9 if you're a student". A card reading the pair
// would say "Book — £18" beside a bar saying "From £9".
//
// So the tests that matter here are the AGREEMENT ones: the card's line and the
// bar's line are computed from the same tiers by the same function, and the
// headline pair is checked to be the thing that could not have said it.

/** The seeded webinar, exactly as src/db/seed.ts writes it. */
const WEBINAR = [
  { label: "Member", pricePennies: 1200, audience: "members" as const, eligibility: "Members only", concession: false },
  { label: "Standard", pricePennies: 1800, audience: "public" as const, eligibility: "Open to all", concession: false },
  { label: "Student / concession", pricePennies: 900, audience: "public" as const, eligibility: null, concession: true },
];

const open = (tiers: { pricePennies: number; audience: "public" | "members" }[]) => ({ tiers, bookingOpen: tiers.length > 0 });

describe("the card and the bar agree", () => {
  it("quotes the £9 student rate a visitor can actually book, not the £18 headline", () => {
    // What the bar says, and what the card says.
    expect(viewerPrice(WEBINAR, false).line).toBe("From £9");
    expect(viewerPriceLine(open(WEBINAR), false)).toBe("From £9");

    // And the reason the card cannot read the pair: the stored public headline
    // is £18 by design, because a concession is not the standard rate.
    expect(deriveFromTiers(WEBINAR).publicPricePennies).toBe(1800);
  });

  // 🛑 A concession is about MEANS, not membership, so the student ticket is
  // never anybody's to withhold: a member is offered their own rate AND the
  // concession.
  it("offers a member their own rate AND the concession, but not the standard one", () => {
    expect(bookableTiers(WEBINAR, true).map((t) => t.label)).toEqual(["Member", "Student / concession"]);
    // The £18 standard rate stays closed: a member of an event that prices
    // members separately books that rather than the public rate, which is what
    // stops the discount being something they have to remember to claim.
    expect(bookableTiers(WEBINAR, true).map((t) => t.label)).not.toContain("Standard");
  });

  // 🛑 AND THE HEADLINE IS STILL THEIR OWN RATE. Bookable and QUOTED are two
  // questions, and this is the pair that keeps them apart: the concession is on
  // the form above, and £12 is what the card says.
  //
  // "From £9" to a member reads as the MEMBER price having dropped — and sells
  // a hardship rate to everybody, the same rule that keeps concession pills off
  // the directory cards. A reduced rate is there to be chosen by whoever needs
  // it, not advertised as the going price.
  it("quotes a member their own rate, not the concession they may also book", () => {
    expect(viewerPrice(WEBINAR, true).line).toBe("£12");
    expect(viewerPrice(WEBINAR, true).memberRate).toBe(true);
    expect(viewerPriceLine(open(WEBINAR), true)).toBe("£12 member rate");
    // The account chip hangs on this flag, so "every bookable rate is a
    // members' rate" would withdraw it from every event with a student ticket —
    // a silent loss on the one screen a member checks.
    expect(viewerPrice(WEBINAR, true).pricesPennies).toEqual([1200]);
  });

  // A visitor's headline does not move: no members' price of theirs to confuse
  // it with, and "From £9" is the honest cheapest way in.
  it("still quotes the concession to a visitor", () => {
    expect(viewerPriceLine(open(WEBINAR), false)).toBe("From £9");
  });

  // The seeded conference: a student member must not be put on Member £65
  // with Student / unwaged £45 greyed underneath.
  it("opens the conference concession to a member while quoting them £65", () => {
    const CONFERENCE = [
      { label: "Member", pricePennies: 6500, audience: "members" as const, eligibility: null, concession: false },
      { label: "Standard", pricePennies: 9500, audience: "public" as const, eligibility: null, concession: false },
      { label: "Student / unwaged", pricePennies: 4500, audience: "public" as const, eligibility: null, concession: true },
    ];
    expect(bookableTiers(CONFERENCE, true).map((t) => t.label)).toEqual(["Member", "Student / unwaged"]);
    expect(viewerPriceLine(open(CONFERENCE), true)).toBe("£65 member rate");
    // A visitor's answer does not move: the standard and the concession.
    expect(bookableTiers(CONFERENCE, false).map((t) => t.label)).toEqual(["Standard", "Student / unwaged"]);
    expect(viewerPriceLine(open(CONFERENCE), false)).toBe("From £45");
  });

  // An event with no concession is untouched by any of this — the member sees
  // one rate, theirs, and the label survives.
  it("still calls a members-only set the member rate", () => {
    const NO_CONCESSION = WEBINAR.filter((t) => !t.concession);
    expect(bookableTiers(NO_CONCESSION, true).map((t) => t.label)).toEqual(["Member"]);
    expect(viewerPrice(NO_CONCESSION, true).memberRate).toBe(true);
    expect(viewerPriceLine(open(NO_CONCESSION), true)).toBe("£12 member rate");
  });

  // 🛑 THE FALLBACK, and it is not a hypothetical worth skipping: an event whose
  // only public rate is a concession would leave a member with nothing quotable
  // once concessions are filtered out, and an empty set renders as "Members
  // only" — a flat lie about an event anybody may book.
  it("quotes the concession rather than nothing when it is all there is", () => {
    const BURSARY_ONLY = [{ label: "Student / unwaged", pricePennies: 900, audience: "public" as const, concession: true }];
    expect(viewerPriceLine(open(BURSARY_ONLY), true)).toBe("£9");
    expect(viewerPrice(BURSARY_ONLY, true).memberRate).toBe(false);
  });
});

describe("one price, or several", () => {
  const ONE = [{ pricePennies: 1800, audience: "public" as const }];

  it("states a single rate rather than hedging it", () => {
    expect(viewerPrice(ONE, false).line).toBe("£18");
    expect(viewerPriceLine(open(ONE), false)).toBe("£18");
  });

  it("says From only where the rates actually differ", () => {
    const two = [...ONE, { pricePennies: 900, audience: "public" as const }];
    expect(viewerPrice(two, false).oneRate).toBe(false);
    expect(viewerPriceLine(open(two), false)).toBe("From £9");
    // Three tiers, one of them dearest: still the cheapest that gets quoted.
    expect(viewerPriceLine(open([...two, { pricePennies: 9500, audience: "public" as const }]), false)).toBe("From £9");
  });

  it("says Free for an event that is free, and never £0", () => {
    expect(ticketPrice(0)).toBe("Free");
    expect(viewerPriceLine(open([{ pricePennies: 0, audience: "public" as const }]), false)).toBe("Free");
  });

  // Not "From Free" — capital F, mid-phrase — for an event with a free taster
  // beside a paid ticket. Sentence case, because it is the tail of a phrase and
  // not a price.
  it("reads as a phrase when the cheapest rate is nothing", () => {
    const taster = [
      { pricePennies: 0, audience: "public" as const },
      { pricePennies: 1800, audience: "public" as const },
    ];
    expect(viewerPriceLine(open(taster), false)).toBe("From free");
  });
});

describe("member or visitor", () => {
  const MIXED = [
    { pricePennies: 1200, audience: "members" as const },
    { pricePennies: 1800, audience: "public" as const },
  ];

  it("gives each reader the rates they can book", () => {
    expect(viewerPrice(MIXED, true).pricesPennies).toEqual([1200]);
    expect(viewerPrice(MIXED, false).pricesPennies).toEqual([1800]);
  });

  it("calls it a member rate only when the event prices members separately", () => {
    expect(viewerPriceLine(open(MIXED), true)).toBe("£12 member rate");
    // No members' tier: a member pays the public rate, and calling that "the
    // member rate" advertises a discount nobody is getting.
    const publicOnly = [{ pricePennies: 1800, audience: "public" as const }];
    expect(viewerPrice(publicOnly, true).memberRate).toBe(false);
    expect(viewerPriceLine(open(publicOnly), true)).toBe("£18");
  });

  it("spells out a spread of members' rates without claiming one figure", () => {
    const twoMemberRates = [
      { pricePennies: 1200, audience: "members" as const },
      { pricePennies: 800, audience: "members" as const },
      { pricePennies: 1800, audience: "public" as const },
    ];
    expect(viewerPriceLine(open(twoMemberRates), true)).toBe("From £8 for members");
    expect(viewerPriceLine(open(twoMemberRates), false)).toBe("£18");
  });

  // The AGM. A members-only event has no public tier at all, so a visitor has
  // nothing to book — and "Free" would be the worst possible thing to tell them.
  it("never shows a members-only event as Free to a visitor", () => {
    const agm = [{ pricePennies: 0, audience: "members" as const }];
    expect(viewerPriceLine(open(agm), false)).toBe("Members only");
    expect(viewerPriceLine(open(agm), true)).toBe("Free for members");
  });
});

describe("nothing to quote", () => {
  // No price SET is not a price of zero: a conference with no tiers yet must
  // not publish "Book — Free".
  it("says Pricing TBA for an event with no tiers, never Free", () => {
    expect(viewerPriceLine({ tiers: [], bookingOpen: false }, false)).toBe("Pricing TBA");
    expect(viewerPriceLine({ tiers: [], bookingOpen: true }, false)).toBe("Pricing TBA");
  });

  it("says Pricing TBA while booking is shut, whatever the tiers say", () => {
    expect(viewerPriceLine({ tiers: WEBINAR, bookingOpen: false }, false)).toBe("Pricing TBA");
  });
});

// Who may come is said on the /events row, so a members' event's row has to say
// it. The same test `deriveFromTiers` stores as `member_only`.
describe("a members' event on a listing", () => {
  it("is members only to a visitor exactly when the stored flag says so", () => {
    const agm = [{ pricePennies: 0, audience: "members" as const }];
    expect(membersOnlyTo(agm, false)).toBe(true);
    expect(deriveFromTiers(agm).memberOnly).toBe(true);
    // A concession or a standard rate opens it to anybody.
    expect(membersOnlyTo(WEBINAR, false)).toBe(false);
    expect(deriveFromTiers(WEBINAR).memberOnly).toBe(false);
    // Not priced yet is not members only.
    expect(membersOnlyTo([], false)).toBe(false);
  });

  it("says nothing to a member, whose event it is", () => {
    expect(membersOnlyTo([{ pricePennies: 0, audience: "members" as const }], true)).toBe(false);
  });
});
