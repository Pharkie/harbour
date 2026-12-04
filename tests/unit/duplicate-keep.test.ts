import { describe, expect, it } from "vitest";

import { suggestKeep } from "../../src/lib/duplicate-keep";

const c = (id: string, over: Partial<{ archived: boolean; current: boolean; lastStart: number | null }> = {}) => ({ id, archived: false, current: false, lastStart: null, ...over });

describe("suggestKeep", () => {
  it("prefers the current membership over a later start", () => {
    expect(suggestKeep([c("a", { lastStart: 5 }), c("b", { current: true, lastStart: 1 })])).toBe("b");
  });
  it("then the latest membership start", () => {
    expect(suggestKeep([c("a", { lastStart: 5 }), c("b", { lastStart: 9 })])).toBe("b");
  });
  it("never an archived record", () => {
    expect(suggestKeep([c("a", { archived: true, current: true }), c("b")])).toBe("b");
    expect(suggestKeep([c("a", { archived: true }), c("b", { archived: true })])).toBeNull();
  });
  it("nothing on a tie", () => {
    expect(suggestKeep([c("a"), c("b")])).toBeNull();
    expect(suggestKeep([c("a", { current: true, lastStart: 3 }), c("b", { current: true, lastStart: 3 })])).toBeNull();
  });
});
