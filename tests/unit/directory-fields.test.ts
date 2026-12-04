import { describe, expect, it } from "vitest";

import {
  ACCESS_OPTIONS,
  CONCESSION_OPTIONS,
  FEES_FACET_OPTIONS,
  LISTING_FIELD_LABELS,
  OFFERS_CONCESSIONS,
  STAFF_LISTING_FIELD_LABELS,
  accessAcrossLocations,
  accessInEffect,
  cardFee,
  isOnlineOnly,
  offersConcessions,
  pickKnown,
} from "../../src/lib/directory-fields.js";

// The three directory dimensions of design notice §78. These are the rules the
// form, the facet rail, the listing card and the public profile all read, so a
// change here changes four surfaces at once — which is the point of the module
// and the reason it is worth pinning.

describe("pickKnown", () => {
  it("keeps only canonical values, in canonical order", () => {
    expect(pickKnown(ACCESS_OPTIONS, ["Hearing loop", "Step-free entrance"])).toEqual(["Step-free entrance", "Hearing loop"]);
  });

  it("drops anything a hand-crafted POST invented", () => {
    expect(pickKnown(CONCESSION_OPTIONS, ["Free parking for life", "Sliding scale"])).toEqual(["Sliding scale"]);
  });
});

describe("isOnlineOnly", () => {
  it("is true for online and not in person", () => {
    expect(isOnlineOnly(["Online"])).toBe(true);
  });

  it("is false when they also see people in person", () => {
    expect(isOnlineOnly(["In person", "Online"])).toBe(false);
  });

  // An unanswered Setting says nothing. Reading it as "online only" would tag a
  // listing "Online only" on the strength of a blank field.
  it("is false when the member has answered nothing", () => {
    expect(isOnlineOnly([])).toBe(false);
    expect(isOnlineOnly(["In person"])).toBe(false);
  });
});

describe("offersConcessions", () => {
  it("counts a ticked concession", () => {
    expect(offersConcessions({ concessions: ["Sliding scale"] })).toBe(true);
  });

  // A member who wrote "from £45" and ticked nothing IS offering a concession,
  // and dropping them would hide the listings the roll-up exists to surface.
  it("counts a concessionary rate on its own", () => {
    expect(offersConcessions({ concessions: [], concessionaryRate: "from £45" })).toBe(true);
  });

  it("is false for nothing, and for whitespace", () => {
    expect(offersConcessions({ concessions: [] })).toBe(false);
    expect(offersConcessions({ concessions: [], concessionaryRate: "   " })).toBe(false);
  });
});

describe("cardFee — the listing card", () => {
  it("shows the fee as the member wrote it", () => {
    expect(cardFee({ fee: "£60–£90" })).toBe("£60–£90");
    expect(cardFee({ fee: "  £75  " })).toBe("£75");
  });

  // 🛑 THE EMPTY-SUMMARY RULE (§46, applied outward by §78). A listing with no
  // fee says NOTHING there — no "Fee on enquiry", no empty row. A summary of
  // nothing reads as an answer, and the answer would be wrong.
  it("returns null when there is no fee", () => {
    expect(cardFee({ fee: "" })).toBeNull();
    expect(cardFee({ fee: "   " })).toBeNull();
    expect(cardFee({})).toBeNull();
    expect(cardFee({ fee: null })).toBeNull();
  });

  // 🛑 AND IT TAKES NO CONCESSIONS AT ALL. A concession pill reads as marketing
  // and steers enquiries towards whoever advertises the cheapest terms. The
  // function cannot show a concession because it is never given one, so putting
  // a pill on the card means changing this signature.
  it("is not given the concessions at all", () => {
    // @ts-expect-error — `concessions` is not part of the signature, and this
    // directive is the guard: adding the field makes it unused, which is itself
    // a type error, so a pill cannot be added quietly. At runtime a member with
    // concessions and no fee shows nothing on their card.
    expect(cardFee({ fee: "", concessions: ["Trainee rate", "Free first conversation"] })).toBeNull();
  });
});

// The facet rail's option lists, which are the OTHER half of the same decision:
// what is off the card stays filterable, or a client would lose their only way
// of finding a therapist they can afford.
describe("the rail's option lists", () => {
  it("offers every concession as a filter, roll-up first", () => {
    expect(FEES_FACET_OPTIONS).toEqual([OFFERS_CONCESSIONS, ...CONCESSION_OPTIONS]);
    // Named one by one rather than by the spread above, because these two are
    // kept off the listing card ON CONDITION that they stay filterable in the
    // rail.
    expect(FEES_FACET_OPTIONS).toContain("Trainee rate");
    expect(FEES_FACET_OPTIONS).toContain("Free first conversation");
  });

  // Five options and the directory's cap of three would mean a "More (2)" — and
  // `minHidden: 3` is what stops that, so all five render. See facets.md; the
  // sums are checked in facets.test.ts.
  it("has five fee options, which is what the directory rail shows without an expander", () => {
    expect(FEES_FACET_OPTIONS).toHaveLength(5);
  });
});

// Access is a dependent group under Setting's "In person" (docs/facets.md, rule
// 8): every option describes a building, so without In person it means nothing.
describe("accessInEffect", () => {
  it("keeps the Access ticks beside an In person tick", () => {
    expect(accessInEffect(["In person"], ["Hearing loop"])).toEqual(["Hearing loop"]);
    expect(accessInEffect(["In person", "Online"], ["Hearing loop"])).toEqual(["Hearing loop"]);
  });

  it("drops them without one, so a box left ticked under a hidden group filters nothing", () => {
    expect(accessInEffect(["Online"], ["Hearing loop"])).toEqual([]);
    expect(accessInEffect([], ["Hearing loop"])).toEqual([]);
  });

  it("drops a value the rail does not offer, so an old link's 'Online only' cannot empty the in-person results", () => {
    expect(accessInEffect(["In person"], ["Online only", "Hearing loop", "hearing loop"])).toEqual(["Hearing loop"]);
    expect(accessInEffect(["In person", "Online"], ["Online only"])).toEqual([]);
  });

  it("offers no 'Online only': Setting asks that, and Access is only the building", () => {
    expect(ACCESS_OPTIONS).not.toContain("Online only");
  });
});

describe("accessAcrossLocations", () => {
  // The UNION, not the intersection: the facet answers "could this person see me
  // somewhere step-free", and the listing then says at which address. An
  // intersection would hide the therapist whose second room is the one that fits.
  it("unions a member's addresses, in canonical order", () => {
    expect(
      accessAcrossLocations([{ access: ["Hearing loop"] }, { access: ["Step-free entrance", "Hearing loop"] }]),
    ).toEqual(["Step-free entrance", "Hearing loop"]);
  });

  it("is empty for a member with no addresses, or none answered", () => {
    expect(accessAcrossLocations([])).toEqual([]);
    expect(accessAcrossLocations([{ access: [] }])).toEqual([]);
  });
});

describe("STAFF_LISTING_FIELD_LABELS", () => {
  it("names the same fields as the member's labels, about the member rather than to them", () => {
    expect(Object.keys(STAFF_LISTING_FIELD_LABELS).sort()).toEqual(Object.keys(LISTING_FIELD_LABELS).sort());
    for (const label of Object.values(STAFF_LISTING_FIELD_LABELS)) expect(label).not.toMatch(/\byou\b/i);
    expect(STAFF_LISTING_FIELD_LABELS.about).toBe("About them");
    expect(LISTING_FIELD_LABELS.about).toBe("About you");
  });
});
