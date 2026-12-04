import { describe, expect, it } from "vitest";

import { noPlaceFor, placeFor } from "../../src/lib/event-waiting-list.js";

// "Full" for the waiting list is "no type THIS reader may book has room", not
// "the total is reached", because ticket types have their own limits. The
// panel, the join and the "a place has come up" email all ask this one
// function.

type T = { label: string; pricePennies: number; audience: "public" | "members"; concession?: boolean; maxPlaces?: number | null; onSaleUntil?: string | null };
const today = "2026-09-27";
const tiers: T[] = [
  { label: "Member", pricePennies: 3000, audience: "members", maxPlaces: 2 },
  { label: "Standard", pricePennies: 4500, audience: "public" },
];
const booked = (by: Record<string, number>) => (t: T) => by[t.label] ?? 0;

describe("placeFor", () => {
  it("is full for everybody when the room is full", () => {
    const room = { capacity: 10, booked: 10 };
    expect(placeFor(tiers, true, booked({ Member: 2, Standard: 8 }), room, today)).toBe("full");
    expect(placeFor(tiers, false, booked({ Member: 2, Standard: 8 }), room, today)).toBe("full");
  });

  it("is full for a member whose own rate is at its limit while the room has space, and open to a visitor", () => {
    const room = { capacity: 10, booked: 3 };
    expect(placeFor(tiers, true, booked({ Member: 2, Standard: 1 }), room, today)).toBe("full");
    expect(placeFor(tiers, false, booked({ Member: 2, Standard: 1 }), room, today)).toBe("open");
  });

  it("is open to that member when a concession still has room, because a concession is anybody's", () => {
    const withConcession: T[] = [...tiers, { label: "Student / unwaged", pricePennies: 1500, audience: "public", concession: true }];
    expect(placeFor(withConcession, true, booked({ Member: 2 }), { capacity: 10, booked: 2 }, today)).toBe("open");
  });

  it("is none for a visitor when the only rate is the members'", () => {
    const membersOnly: T[] = [{ label: "Member", pricePennies: 3000, audience: "members" }];
    expect(placeFor(membersOnly, false, booked({}), { capacity: 10, booked: 10 }, today)).toBe("none");
  });

  it("is none when every rate open to the reader was an early rate that has ended", () => {
    const ended: T[] = [{ label: "Early bird", pricePennies: 3000, audience: "public", onSaleUntil: "2026-09-01" }];
    expect(placeFor(ended, false, booked({}), { capacity: 10, booked: 10 }, today)).toBe("none");
  });

  it("is open on an uncapped event with no limits", () => {
    expect(placeFor(tiers.map((t) => ({ ...t, maxPlaces: null })), true, booked({ Member: 500 }), { capacity: null, booked: 500 }, today)).toBe("open");
  });
});

// The listings' question (the homepage card, the /events row, the account
// card): the panel's "full", from the per-type count a summary carries, keyed
// by the type's id. Asking only whether the ROOM is full would offer "Book"
// where every rate is at its own limit.
describe("noPlaceFor", () => {
  const types = [
    { id: "m", label: "Member", pricePennies: 3000, audience: "members" as const, maxPlaces: 2 },
    { id: "s", label: "Standard", pricePennies: 4500, audience: "public" as const, maxPlaces: 3 },
  ];

  it("is true for everybody when every rate is at its own limit, though the room has space", () => {
    const e = { capacity: 40, booked: 5, tiers: types, bookedByType: { m: 2, s: 3 } };
    expect(noPlaceFor(e, true, today)).toBe(true);
    expect(noPlaceFor(e, false, today)).toBe(true);
  });

  it("is the reader's own answer when only some rates are at their limits", () => {
    const e = { capacity: 40, booked: 2, tiers: types, bookedByType: { m: 2 } };
    expect(noPlaceFor(e, true, today)).toBe(true);
    expect(noPlaceFor(e, false, today)).toBe(false);
  });

  it("is true when the room is full, even for a reader with no rate of their own", () => {
    const membersOnly = { capacity: 10, booked: 10, tiers: [types[0]!], bookedByType: { m: 1 } };
    expect(noPlaceFor(membersOnly, false, today)).toBe(true);
  });

  it("is false while a rate has room", () => {
    expect(noPlaceFor({ capacity: 40, booked: 1, tiers: types, bookedByType: { s: 1 } }, false, today)).toBe(false);
  });
});
