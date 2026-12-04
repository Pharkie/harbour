import { describe, expect, it } from "vitest";
import { memberUnplacedLine, NOT_TRIED, PLACED_FAILURE_LABELS } from "../../src/lib/placed-country.js";

describe("memberUnplacedLine — what a member sees under their own address", () => {
  it("says nothing for the machinery's states (not tried, service down)", () => {
    expect(memberUnplacedLine(NOT_TRIED)).toBeNull();
    expect(memberUnplacedLine(PLACED_FAILURE_LABELS.unavailable)).toBeNull();
    expect(memberUnplacedLine(null)).toBeNull();
  });
  it("names the two things a member can fix, in their terms", () => {
    expect(memberUnplacedLine(PLACED_FAILURE_LABELS.postcode_unknown)).toMatch(/postcode/);
    expect(memberUnplacedLine(PLACED_FAILURE_LABELS.town_not_found)).toMatch(/town/);
  });
});
