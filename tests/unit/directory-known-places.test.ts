import { describe, expect, it } from "vitest";
import { knownArea, knownAreas } from "../../src/lib/directory-known-places.js";
import { searchWords } from "../../src/lib/directory-search.js";

// The search and the warm-up's dry run key a place by searchWords; the store
// pins a key, and the lookup asks the world for it, only when knownArea
// knows that key. A hyphenated name ("guinea-bissau") once missed, so the
// warm-up listed it as missing on every run.
describe("known areas by the search's key", () => {
  it("knows every listed area by the key the search gives it", () => {
    const missed = knownAreas().filter(([name, kind]) => knownArea(searchWords(name).join(" ")) !== kind);
    expect(missed).toEqual([]);
  });

  it("knows Guinea-Bissau typed with a hyphen or a space", () => {
    expect(knownArea("guinea-bissau")).toBe("country");
    expect(knownArea("guinea bissau")).toBe("country");
    expect(knownArea("Guinea Bissau")).toBe("country");
    expect(knownArea("guinea")).toBe("country");
    expect(knownArea("bissau")).toBeNull();
  });
});
