import { describe, expect, it } from "vitest";

import { filterReadableBy } from "../../src/lib/people-list.js";

// A filter value that names a field of its own (Archived, Not placed, renewal
// outstanding) is asked about whether it comes as a list or as one value: a
// stored filter is JSON and may hold either.
describe("filterReadableBy", () => {
  const emails = { role: "emails_admin", roles: ["emails_admin"] } as never;
  it("refuses a value its reader's list can't show, as a list or as one value", () => {
    expect(filterReadableBy(emails, {})).toBe(true);
    expect(filterReadableBy(emails, { filing: ["Archived"] })).toBe(false);
    expect(filterReadableBy(emails, { filing: "Archived" } as never)).toBe(false);
  });
});
