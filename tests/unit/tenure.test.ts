import { describe, expect, it } from "vitest";

import { tenure } from "../../src/admin/data.js";

describe("tenure (People → Member for)", () => {
  it("is blank without a history, so the caller's dash shows", () => {
    expect(tenure(null)).toBe("");
    expect(tenure(undefined)).toBe("");
  });

  it("words the years actually held", () => {
    expect(tenure(12)).toBe("12 years");
    expect(tenure(1)).toBe("1 year");
    expect(tenure(0)).toBe("this year");
  });
});
