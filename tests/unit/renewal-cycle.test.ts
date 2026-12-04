import { describe, expect, it } from "vitest";

import { lifeCycleEnd, toCycleKey } from "../../src/lib/renewal-cycle.js";

// A life member's cycle ends on the anniversary of the LONDON day they started.
// Imported starts sit at London midnight, which in summer is 23:00 UTC the day
// before: read as a UTC day, the cycle ended (and the check opened) on the eve.
describe("a life member's cycle end", () => {
  const now = new Date("2026-03-01T12:00:00Z");

  it("falls on the anniversary of a start at a London summer midnight, not its eve", () => {
    const started = new Date("2015-06-14T23:00:00Z"); // 00:00 BST, 15 June
    expect(toCycleKey(lifeCycleEnd(started, now)!)).toBe("2026-06-15");
  });

  it("does not roll on to next year on the eve itself", () => {
    const started = new Date("2015-06-14T23:00:00Z");
    expect(toCycleKey(lifeCycleEnd(started, new Date("2026-06-14T20:00:00Z"))!)).toBe("2026-06-15");
    expect(toCycleKey(lifeCycleEnd(started, new Date("2026-06-16T09:00:00Z"))!)).toBe("2027-06-15");
  });

  it("is unchanged for a winter start, when London is on UTC", () => {
    const started = new Date("2015-01-10T00:00:00Z");
    expect(toCycleKey(lifeCycleEnd(started, now)!)).toBe("2027-01-10");
  });
});
