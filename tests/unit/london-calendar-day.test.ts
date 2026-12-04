import { describe, expect, it } from "vitest";
import { londonDayKey } from "../../src/lib/format.js";

describe("londonDayKey", () => {
  it("reads a summer-evening UTC stamp as the NEXT London day", () => {
    expect(londonDayKey(new Date("2026-09-27T23:22:00Z"))).toBe("2026-09-28");
  });
  it("agrees with UTC in winter", () => {
    expect(londonDayKey(new Date("2026-01-15T23:22:00Z"))).toBe("2026-01-15");
  });
});
