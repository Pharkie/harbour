import { describe, expect, it } from "vitest";

import { cpdCategoryPatch, cpdHoursToSave, showsCpdHours } from "../../src/lib/event-cpd";

describe("the event form's CPD pair", () => {
  it("draws the hours box only once a category is chosen", () => {
    expect(showsCpdHours(null)).toBe(false);
    expect(showsCpdHours(1)).toBe(true);
  });

  it("changing the category never touches the typed hours, so they come back before save", () => {
    let draft = { cpdActivityType: 1 as number | null, cpdHours: 6 as number | null };
    draft = { ...draft, ...cpdCategoryPatch("") };
    expect(showsCpdHours(draft.cpdActivityType)).toBe(false);
    expect(draft.cpdHours).toBe(6);
    draft = { ...draft, ...cpdCategoryPatch("1") };
    expect(showsCpdHours(draft.cpdActivityType)).toBe(true);
    expect(draft.cpdHours).toBe(6);
    expect(cpdHoursToSave(draft)).toBe(6);
  });

  it("saving with no category stores null hours", () => {
    expect(cpdHoursToSave({ cpdActivityType: null, cpdHours: 6 })).toBeNull();
    expect(cpdHoursToSave({ cpdActivityType: null, cpdHours: null })).toBeNull();
  });
});
