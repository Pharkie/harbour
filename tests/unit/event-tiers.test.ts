import { describe, expect, it } from "vitest";

import { DEFAULT_EVENT_TICKET_TIERS, keptTypeIds } from "../../src/lib/event-tiers.js";

describe("the tiers a new event opens with", () => {
  it("are Standard, Member and Student, and Student is a concession so it stays out of the headline price", () => {
    expect(DEFAULT_EVENT_TICKET_TIERS.map((t) => [t.label, t.pricePennies, t.audience, t.concession])).toEqual([
      ["Standard", 2000, "public", false],
      ["Member", 1500, "members", false],
      ["Student", 1500, "public", true],
    ]);
    // The note is where "with valid student ID" belongs — it qualifies the tier,
    // it does not gate it. Nothing enforces this string, deliberately.
    expect(DEFAULT_EVENT_TICKET_TIERS.find((t) => t.label === "Student")?.eligibility).toBe("With valid student ID");
  });
});

// Which existing type rows a save keeps. Tickets are counted by their type's
// id, so an id has to outlive a save: the rename case is the one that matters
// most.
describe("keptTypeIds", () => {
  const existing = [
    { id: "a", label: "Early bird" },
    { id: "b", label: "Standard" },
    { id: "c", label: "Student" },
  ];

  it("keeps a renamed type by its id", () => {
    expect(keptTypeIds(existing, [{ id: "a", label: "Early rate" }, { id: "b", label: "Standard" }, { id: "c", label: "Student" }])).toEqual(["a", "b", "c"]);
  });

  it("follows the id through a reorder", () => {
    expect(keptTypeIds(existing, [{ id: "c", label: "Student" }, { id: "a", label: "Early bird" }, { id: "b", label: "Standard" }])).toEqual(["c", "a", "b"]);
  });

  it("keeps by label a save that sends no ids, so an unchanged form re-creates nothing", () => {
    expect(keptTypeIds(existing, [{ label: "Early bird" }, { label: "Standard" }, { label: "Student" }])).toEqual(["a", "b", "c"]);
  });

  it("a type the save no longer sends is not kept, and a new one is a new row", () => {
    expect(keptTypeIds(existing, [{ id: "b", label: "Standard" }, { label: "Group" }])).toEqual(["b", null]);
  });

  it("keeps each row at most once: a second tier with the same id or label is new", () => {
    expect(keptTypeIds(existing, [{ id: "b", label: "Standard" }, { id: "b", label: "Standard" }])).toEqual(["b", null]);
    expect(keptTypeIds(existing, [{ label: "Standard" }, { label: "Standard" }])).toEqual(["b", null]);
  });

  it("an id first, before any label: an id-less tier cannot take a row another tier names", () => {
    // The id-less "Standard" is typed ahead of the row that claims "b" by id.
    expect(keptTypeIds(existing, [{ label: "Standard" }, { id: "b", label: "Standard (door)" }])).toEqual([null, "b"]);
  });

  it("🛑 an id that is not one of this event's rows claims nothing (a copy of another event's type)", () => {
    expect(keptTypeIds(existing, [{ id: "zzz", label: "Something else" }])).toEqual([null]);
  });

  it("an event with no types yet keeps nothing", () => {
    expect(keptTypeIds([], [{ id: "a", label: "Early bird" }, { label: "Standard" }])).toEqual([null, null]);
  });
});
