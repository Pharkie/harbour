import { describe, expect, it } from "vitest";

import { availableSources, parsePageParam } from "../../src/lib/site-search.js";

describe("site search sources", () => {
  it("drops the journal while its section is offline, keeps the rest", () => {
    expect(availableSources([])).toContain("journal");
    const off = availableSources(["journal"]);
    expect(off).not.toContain("journal");
    expect(off).toContain("pages");
  });
});

describe("page param", () => {
  it.each([
    ["1.5", 1],
    ["2.9", 2],
    ["1e20", 10_000],
    ["1e400", 1],
    ["-3", 1],
    ["abc", 1],
    ["0", 1],
    [null, 1],
    ["7", 7],
  ])("%s -> %s", (raw, want) => expect(parsePageParam(raw)).toBe(want));
});
