import { describe, expect, it } from "vitest";

import { penniesToPounds } from "../../src/lib/format.js";
import { isoDate, isoTimestamp, money, oneLine, plain, yesNo } from "../../src/lib/export-format.js";

// The cell rules for the CSV downloads. Each came from a real importer's
// documentation rather than taste.

describe("export cells", () => {
  it("writes ISO 8601 dates, and blank for an absent or unparseable one", () => {
    expect(isoDate(new Date("2026-08-17T13:45:00Z"))).toBe("2026-08-17");
    expect(isoTimestamp(new Date("2026-08-17T13:45:00Z"))).toBe("2026-08-17T13:45:00.000Z");
    expect(isoDate(null)).toBe("");
    expect(isoDate("not a date")).toBe("");
  });

  it("writes the London day, as the screens give it, in BST and in GMT", () => {
    // A period ending at London midnight in BST is 23:00 UTC the day before.
    expect(isoDate(new Date("2027-05-05T23:00:00Z"))).toBe("2027-05-06");
    expect(isoDate(new Date("2027-01-15T00:00:00Z"))).toBe("2027-01-15");
    // A typed day stored as UTC midnight is that day in both.
    expect(isoDate(new Date("2027-05-06T00:00:00Z"))).toBe("2027-05-06");
    expect(isoDate("2027-07-31")).toBe("2027-07-31");
  });

  it("writes money with two decimals and no symbol, unlike penniesToPounds", () => {
    expect(money(1850)).toBe("18.50");
    expect(money(1800)).toBe("18.00");
    expect(penniesToPounds(1800)).toBe("18");
    // "Not refunded" and "refunded nothing" are different facts.
    expect(money(null)).toBe("");
  });

  it("writes Yes and No, blank for unknown, and free text on one line", () => {
    expect(yesNo(true)).toBe("Yes");
    expect(yesNo(null)).toBe("");
    expect(oneLine("12 Odos Athinas\nAthens\n\n  Greece")).toBe("12 Odos Athinas Athens Greece");
    expect(plain("  Ó Súilleabháin — Zürich ")).toBe("Ó Súilleabháin — Zürich");
  });
});
