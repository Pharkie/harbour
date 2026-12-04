import { describe, expect, it } from "vitest";

import { FEW_PLACES_LEFT, fewPlacesLeft, isFull, limitAboveTotal, placesForPublicPanel, placesLeft, placesLine, typeBooked, typeLimitForPublicPanel, typePlacesLeft, type EventPlaces } from "../../src/lib/event-capacity.js";
import { normaliseMaxPlaces } from "../../src/lib/event-tiers.js";

// The rule three surfaces share: the homepage's next-event card, the /events
// row and the booking panel. Asking it anywhere else lets the card offer
// "Book — £18" for an event whose own page says "Sold out." (tests/e2e/home.spec.ts
// checks that pair, end to end).
//
// Written against the RULE rather than the pages, because the failure is never
// arithmetic: it is two places asking different questions. These cases are the
// ones a card gets wrong when somebody reimplements it in a template.

describe("placesLeft", () => {
  it("counts down from the capacity", () => {
    expect(placesLeft({ capacity: 150, booked: 116 })).toBe(34);
    expect(placesLeft({ capacity: 1, booked: 0 })).toBe(1);
  });

  it("🛑 a capacity of null is UNLIMITED, not zero", () => {
    // The reading group in somebody's front room. A number here would make every
    // uncapped event full, which is the opposite of what null means.
    expect(placesLeft({ capacity: null, booked: 0 })).toBeNull();
    expect(placesLeft({ capacity: null, booked: 9000 })).toBeNull();
  });

  it("floors at zero when an event is over-booked", () => {
    // A cap lowered after people booked. "−3 places left" is not a thing any
    // page should be handed, and a negative would slip past `=== 0`.
    expect(placesLeft({ capacity: 10, booked: 13 })).toBe(0);
  });
});

describe("placesLine", () => {
  it("states the capacity and what is left, or says there is no limit", () => {
    expect(placesLine({ capacity: 100, booked: 103 })).toBe("100 places · 0 left");
    expect(placesLine({ capacity: null, booked: 5 })).toBe("Unlimited");
  });
});

describe("isFull", () => {
  it("is true only once the places run out", () => {
    expect(isFull({ capacity: 20, booked: 19 })).toBe(false);
    expect(isFull({ capacity: 20, booked: 20 })).toBe(true);
    expect(isFull({ capacity: 20, booked: 21 })).toBe(true);
  });

  it("🛑 an uncapped event is never full, however many have booked", () => {
    expect(isFull({ capacity: null, booked: 0 })).toBe(false);
    expect(isFull({ capacity: null, booked: 500 })).toBe(false);
  });

  it("an event with no places at all is full before anybody books", () => {
    // `updateEvent` clamps capacity at 0, so this is a state the record can
    // actually hold — and `bookEvent` refuses every booking on it, so the pages
    // must say so rather than offering one.
    expect(isFull({ capacity: 0, booked: 0 })).toBe(true);
  });
});

// A ticket type's "At most N places". The numbers are the WordPress
// conference's own: Students 33, Members 65, Non-members 2, on a room of
// 100. A ceiling drawn from the total, NOT a split of it.
describe("typePlacesLeft", () => {
  const room = { capacity: 100, booked: 40 };

  it("counts down from the type's own limit", () => {
    expect(typePlacesLeft({ maxPlaces: 33 }, 15, room)).toBe(18);
  });

  it("🛑 never claims more than the EVENT has left: the limits are not a split", () => {
    // Members 65 with 10 of its own taken, but the room is down to 5.
    expect(typePlacesLeft({ maxPlaces: 65 }, 10, { capacity: 100, booked: 95 })).toBe(5);
  });

  it("a type with no limit has what the event has, and an uncapped one with no limit has no number at all", () => {
    expect(typePlacesLeft({ maxPlaces: null }, 3, room)).toBe(60);
    expect(typePlacesLeft({}, 3, room)).toBe(60);
    expect(typePlacesLeft({ maxPlaces: null }, 3, { capacity: null, booked: 3 })).toBeNull();
  });

  it("a limited type on an uncapped event runs on its own limit, clamped at zero", () => {
    expect(typePlacesLeft({ maxPlaces: 2 }, 1, { capacity: null, booked: 50 })).toBe(1);
    expect(typePlacesLeft({ maxPlaces: 2 }, 5, { capacity: null, booked: 50 })).toBe(0);
  });
});

describe("limitAboveTotal", () => {
  const wp = [
    { label: "Society Students", maxPlaces: 33 },
    { label: "Members", maxPlaces: 65 },
    { label: "Non-members", maxPlaces: 2 },
  ];

  it("accepts limits that add up to the total, and limits that add up to MORE", () => {
    expect(limitAboveTotal(wp, 100)).toBeNull();
    expect(limitAboveTotal([...wp, { label: "Guests", maxPlaces: 100 }], 100)).toBeNull();
  });

  it("names the first type whose limit is above the total", () => {
    expect(limitAboveTotal(wp, 60)?.label).toBe("Members");
  });

  it("an uncapped event takes any limit, and a blank limit is never over", () => {
    expect(limitAboveTotal(wp, null)).toBeNull();
    expect(limitAboveTotal([{ label: "Standard", maxPlaces: null }], 0)).toBeNull();
  });
});

describe("normaliseMaxPlaces", () => {
  it("blank is no limit; a number is whole places, never negative", () => {
    expect(normaliseMaxPlaces(null)).toBeNull();
    expect(normaliseMaxPlaces(undefined)).toBeNull();
    expect(normaliseMaxPlaces("")).toBeNull();
    expect(normaliseMaxPlaces(33)).toBe(33);
    expect(normaliseMaxPlaces("65")).toBe(65);
    expect(normaliseMaxPlaces(2.4)).toBe(2);
    expect(normaliseMaxPlaces(-3)).toBe(0);
    expect(normaliseMaxPlaces("50%")).toBeNull();
    expect(normaliseMaxPlaces(Number.NaN)).toBeNull();
  });
});

// 🛑 THE PUBLIC SEES A COUNT ONLY ONCE PLACES ARE SHORT. "34 of 150 left"
// would tell everyone how an event is selling. One threshold, every event,
// every public surface.
describe("fewPlacesLeft", () => {
  const left = (n: number) => fewPlacesLeft({ capacity: 150, booked: 150 - n });

  it("says nothing with more than ten left", () => {
    expect(FEW_PLACES_LEFT).toBe(10);
    expect(left(11)).toBeNull();
    expect(left(34)).toBeNull();
  });

  it("counts them at ten and under", () => {
    expect(left(10)).toBe("Only 10 places left");
    expect(left(6)).toBe("Only 6 places left");
    expect(left(1)).toBe("Only 1 place left");
  });

  it("says nothing at none, which is \"No places available.\", said elsewhere", () => {
    expect(left(0)).toBeNull();
    expect(fewPlacesLeft({ capacity: 10, booked: 13 })).toBeNull();
  });

  it("says nothing for an uncapped event", () => {
    expect(fewPlacesLeft({ capacity: null, booked: 0 })).toBeNull();
    expect(fewPlacesLeft({ capacity: null, booked: 145 })).toBeNull();
  });
});

// The booking panel's props are printed into the page source, so it is handed
// numbers that decide what the real ones decide and reveal no more.
describe("placesForPublicPanel", () => {
  const panel = (capacity: number | null, booked: number) => placesForPublicPanel({ capacity, booked });

  it("hides the count when there are plenty", () => {
    const a = panel(150, 116);
    const b = panel(150, 20);
    expect(a).toEqual(b);
    expect(JSON.stringify(a)).not.toMatch(/150|116|34/);
  });

  it("decides the same things as the real pair", () => {
    for (const [capacity, booked] of [
      [150, 116],
      [150, 135],
      [150, 144],
      [150, 149],
      [150, 150],
      [10, 13],
      [null, 40],
    ] as const) {
      const real: EventPlaces = { capacity, booked };
      const shown = panel(capacity, booked);
      expect(isFull(shown), `full at ${booked}/${capacity}`).toBe(isFull(real));
      expect(fewPlacesLeft(shown), `line at ${booked}/${capacity}`).toBe(fewPlacesLeft(real));
    }
  });
});

// A type's "At most N places" goes to the panel the same way: a stand-in with
// nothing booked against it, deciding what the real limit and count decide.
describe("typeLimitForPublicPanel", () => {
  it("hides the limit and the count when the type has plenty", () => {
    const a = typeLimitForPublicPanel(33, 15);
    expect(a).toBe(typeLimitForPublicPanel(33, 2));
    expect(String(a)).not.toMatch(/^(33|15|18)$/);
  });

  it("no limit stays no limit", () => {
    expect(typeLimitForPublicPanel(null, 4)).toBeNull();
    expect(typeLimitForPublicPanel(undefined, 0)).toBeNull();
  });

  it("decides the same things as the real limit and count", () => {
    for (const [maxPlaces, typeBooked, capacity, booked] of [
      [33, 15, 150, 116],
      [33, 27, 150, 116],
      [33, 33, 150, 116],
      [33, 40, 150, 116],
      [65, 10, 100, 95],
      [2, 1, null, 50],
      [2, 2, null, 50],
      [33, 15, 150, 150],
    ] as const) {
      const realEvent: EventPlaces = { capacity, booked };
      const shownEvent = placesForPublicPanel(realEvent);
      const real = typePlacesLeft({ maxPlaces }, typeBooked, realEvent);
      const shown = typePlacesLeft({ maxPlaces: typeLimitForPublicPanel(maxPlaces, typeBooked) }, 0, shownEvent);
      // "· no places available" on the row.
      expect(shown === 0, `full at ${typeBooked}/${maxPlaces} on ${booked}/${capacity}`).toBe(real === 0);
    }
  });
});

describe("typeBooked", () => {
  it("reads a type's count by its id, not its label", () => {
    expect(typeBooked({ "type-a": 15 }, { id: "type-a" })).toBe(15);
    expect(typeBooked({ "type-a": 15 }, { id: "type-b" })).toBe(0);
  });

  it("a type with no id yet (just added in the editor) has taken none", () => {
    expect(typeBooked({ "type-a": 15 }, {})).toBe(0);
  });
});
