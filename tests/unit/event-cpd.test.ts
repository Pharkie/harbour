import { describe, expect, it } from "vitest";

import { cpdCategoryPatch, showsCpdHours } from "../../src/lib/event-cpd";

describe("the event form's CPD pair", () => {
  it("draws the hours box only once a category is chosen", () => {
    expect(showsCpdHours(null)).toBe(false);
    expect(showsCpdHours(1)).toBe(true);
  });

  it("choosing a category leaves the stored hours alone", () => {
    const patch = cpdCategoryPatch("2");
    expect(patch).toEqual({ cpdActivityType: 2 });
    expect("cpdHours" in patch).toBe(false);
  });

  it("clearing the category clears the hours with it", () => {
    expect(cpdCategoryPatch("")).toEqual({ cpdActivityType: null, cpdHours: null });
  });
});
