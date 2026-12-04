import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { dueDateFor } from "../../src/services/erasure-requests.js";
import { londonDayKey } from "../../src/lib/format.js";

// The erasure deadline is one calendar month from the LONDON day a request
// arrived, at its London time of day. Production sets no `TZ`, so the process
// runs in UTC: this file does too, which is where a server-zone count shows.
// UK clocks go back at 01:00 UTC on Sun 25 Oct 2026 and forward at 01:00 UTC on
// Sun 28 Mar 2027.

const was = process.env.TZ;
beforeAll(() => {
  process.env.TZ = "UTC";
});
afterAll(() => {
  if (was === undefined) delete process.env.TZ;
  else process.env.TZ = was;
});

const due = (iso: string) => dueDateFor(new Date(iso)).toISOString();

describe("dueDateFor, before the spring change (28 Mar 2027 01:00 UTC)", () => {
  it("a request in the last hour of 28 Feb 2027 GMT falls due on 28 March, London", () => {
    // 23:30 GMT → 23:30 BST on Sun 28 Mar. A UTC count gives 00:30 BST on
    // Mon 29 Mar, a day late.
    expect(due("2027-02-28T23:30:00Z")).toBe("2027-03-28T22:30:00.000Z");
    expect(londonDayKey(dueDateFor(new Date("2027-02-28T23:30:00Z")))).toBe("2027-03-28");
  });

  it("an hour earlier on the same day is due on the same London day", () => {
    expect(due("2027-02-28T22:30:00Z")).toBe("2027-03-28T21:30:00.000Z");
  });

  it("a request either side of the change itself falls due on 28 April", () => {
    // 00:30 GMT, then 02:30 BST, on Sun 28 Mar 2027.
    expect(due("2027-03-28T00:30:00Z")).toBe("2027-04-27T23:30:00.000Z");
    expect(due("2027-03-28T01:30:00Z")).toBe("2027-04-28T01:30:00.000Z");
    expect(londonDayKey(dueDateFor(new Date("2027-03-28T00:30:00Z")))).toBe("2027-04-28");
  });
});

describe("dueDateFor, before the autumn change (25 Oct 2026 01:00 UTC)", () => {
  it("a request just after midnight BST counts from that London day", () => {
    // 00:30 BST on Fri 2 Oct 2026 is 23:30 UTC on the 1st: due 00:30 GMT on
    // Mon 2 Nov, not on the 1st.
    expect(due("2026-10-01T23:30:00Z")).toBe("2026-11-02T00:30:00.000Z");
  });

  it("a request either side of the change itself falls due on 25 November", () => {
    // 01:30 BST, then 01:30 GMT, on Sun 25 Oct 2026.
    expect(due("2026-10-25T00:30:00Z")).toBe("2026-11-25T01:30:00.000Z");
    expect(due("2026-10-25T01:30:00Z")).toBe("2026-11-25T01:30:00.000Z");
  });
});

it("dueDateFor clamps to the end of the London month", () => {
  // 00:30 BST on Mon 31 May 2027 is 23:30 UTC on the 30th: due 00:30 BST on
  // Wed 30 June, the month's last day, not on 1 July.
  expect(due("2027-05-30T23:30:00Z")).toBe("2027-06-29T23:30:00.000Z");
  expect(londonDayKey(dueDateFor(new Date("2027-05-30T23:30:00Z")))).toBe("2027-06-30");
});

it("dueDateFor puts a date-only arrival, as the form sends it, on the same London day a month on", () => {
  // The form posts "2027-03-01", read as UTC midnight: 00:00 GMT on 1 March.
  expect(londonDayKey(dueDateFor(new Date("2027-03-01")))).toBe("2027-04-01");
  expect(londonDayKey(dueDateFor(new Date("2026-10-31")))).toBe("2026-11-30");
});
