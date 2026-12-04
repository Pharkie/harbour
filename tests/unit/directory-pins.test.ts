import { describe, expect, it } from "vitest";

import { pinsOf, type PinnableMember } from "../../src/lib/directory-pins";

// One pin per published address. Pure, so it can be pinned down exactly here
// rather than by counting dots on a clustered Leaflet map.

type Member = PinnableMember & { first: string };
const member = (over: Partial<Member> & { id: string }): Member => ({ first: "A", lat: 51.5, lng: -0.12, ...over });

describe("pinsOf", () => {
  it("gives a member with no places their single point, as before work locations", () => {
    expect(pinsOf([member({ id: "m1" })])).toMatchObject([{ id: "m1", lat: 51.5, lng: -0.12, label: null }]);
  });

  it("treats an empty places list the same as none", () => {
    expect(pinsOf([member({ id: "m1", places: [] })])).toHaveLength(1);
  });

  it("gives one pin per published address, all pointing at the same member", () => {
    const pins = pinsOf([
      member({
        id: "m2",
        places: [
          { lat: 50.82, lng: -0.13, label: null }, // their own address
          { lat: 51.49, lng: -0.22, label: "Hammersmith practice" },
          { lat: 51.46, lng: -0.13, label: "Clapham practice" },
        ],
      }),
    ]);
    expect(pins).toHaveLength(3);
    expect(new Set(pins.map((p) => p.id))).toEqual(new Set(["m2"]));
    expect(pins.map((p) => p.label)).toEqual([null, "Hammersmith practice", "Clapham practice"]);
  });

  it("keys every pin uniquely — the map stores markers by key, and a collision would drop one", () => {
    const pins = pinsOf([
      member({ id: "m3", places: [{ lat: 1, lng: 1, label: null }, { lat: 2, lng: 2, label: "Second" }] }),
      member({ id: "m4", places: [{ lat: 3, lng: 3, label: null }] }),
    ]);
    expect(new Set(pins.map((p) => p.key)).size).toBe(pins.length);
  });

  it("carries the member through, so a pin's popup and link need no second lookup", () => {
    const [pin] = pinsOf([member({ id: "m5", first: "Jo", places: [{ lat: 1, lng: 1, label: "Room" }] })]);
    expect(pin?.member.first).toBe("Jo");
  });
});
