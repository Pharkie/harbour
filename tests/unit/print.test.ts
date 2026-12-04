import { describe, expect, it } from "vitest";

import { countLine, filterSummary } from "../../src/lib/print.js";

describe("print captions", () => {
  it("lists only the dimensions actually filtered", () => {
    expect(
      filterSummary([
        { label: "Membership", values: ["Student", "UK"] },
        { label: "Country", values: [] },
        { label: "Status", values: ["Active"] },
      ]),
    ).toEqual(["Membership: Student, UK", "Status: Active"]);
  });

  it("says so explicitly when nothing is filtered", () => {
    // Not an empty array: on paper, silence reads as "the filters didn't print",
    // and a complete list and a narrowed one then look identical.
    expect(filterSummary([{ label: "Country", values: [] }])).toEqual(["No filters — every row in the list"]);
  });

  it("shows the denominator only when the list is narrowed", () => {
    expect(countLine(722, 722, "person", "people")).toBe("722 people");
    expect(countLine(40, 722, "person", "people")).toBe("40 of 722 people");
    expect(countLine(1, 722, "person", "people")).toBe("1 of 722 people");
  });

  it("uses the singular when a whole list is one row", () => {
    expect(countLine(1, 1, "person", "people")).toBe("1 person");
  });
});
