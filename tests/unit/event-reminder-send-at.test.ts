import { describe, expect, it } from "vitest";

import { REMINDER_OFFSET_DAYS, reminderSendAt } from "../../src/lib/event-reminders.js";
import { londonDayKey, londonTime, shiftDayKey } from "../../src/lib/format.js";

// UK clocks go back at 01:00 UTC on Sun 25 Oct 2026 and forward at 01:00 UTC on
// Sun 28 Mar 2027. A reminder goes N LONDON days before the event, at the
// event's own London time, whichever side of a change each falls.

describe("reminderSendAt, across the autumn change (25 Oct 2026 01:00 UTC)", () => {
  it("'1 week before' a 10:00 GMT Saturday goes at 10:00 BST the Saturday before", () => {
    // Sat 31 Oct 2026 10:00 GMT → Sat 24 Oct 10:00 BST, not 11:00 BST.
    expect(reminderSendAt(new Date("2026-10-31T10:00:00Z"), 7).toISOString()).toBe("2026-10-24T09:00:00.000Z");
  });

  it("'1 day before' an event just after the change goes at its hour on the day before", () => {
    // Sun 25 Oct 2026 10:00 GMT → Sat 24 Oct 10:00 BST.
    expect(reminderSendAt(new Date("2026-10-25T10:00:00Z"), 1).toISOString()).toBe("2026-10-24T09:00:00.000Z");
  });

  it("keeps the London day for a late-evening event", () => {
    // Sat 31 Oct 2026 23:30 GMT → Sat 24 Oct 23:30 BST. Seven 24-hour days
    // back is 00:30 BST on Sunday, the wrong day.
    expect(reminderSendAt(new Date("2026-10-31T23:30:00Z"), 7).toISOString()).toBe("2026-10-24T22:30:00.000Z");
  });

  it("is unchanged when no change falls between", () => {
    // Sat 24 Oct 2026 10:00 BST → Sat 17 Oct 10:00 BST: both before.
    expect(reminderSendAt(new Date("2026-10-24T09:00:00Z"), 7).toISOString()).toBe("2026-10-17T09:00:00.000Z");
    // Sat 7 Nov 2026 10:00 GMT → Sat 31 Oct 10:00 GMT: both after.
    expect(reminderSendAt(new Date("2026-11-07T10:00:00Z"), 7).toISOString()).toBe("2026-10-31T10:00:00.000Z");
  });

  it("holds the event's London hour for every offset an organiser can pick", () => {
    // Tue 27 Oct 2026 10:00 GMT: '1 day before' stays in GMT, every other
    // offset crosses back into BST.
    const startsAt = new Date("2026-10-27T10:00:00Z");
    for (const days of REMINDER_OFFSET_DAYS) {
      const sendAt = reminderSendAt(startsAt, days);
      expect(londonTime(sendAt), `${days} days before`).toBe("10:00");
      expect(londonDayKey(sendAt), `${days} days before`).toBe(shiftDayKey("2026-10-27", -days));
    }
  });
});

describe("reminderSendAt, across the spring change (28 Mar 2027 01:00 UTC)", () => {
  it("'1 week before' a 10:00 BST Saturday goes at 10:00 GMT the Saturday before", () => {
    // Sat 3 Apr 2027 10:00 BST → Sat 27 Mar 10:00 GMT, not 09:00 GMT.
    expect(reminderSendAt(new Date("2027-04-03T09:00:00Z"), 7).toISOString()).toBe("2027-03-27T10:00:00.000Z");
  });

  it("'1 day before' an event just after the change goes at its hour on the day before", () => {
    // Sun 28 Mar 2027 10:00 BST → Sat 27 Mar 10:00 GMT.
    expect(reminderSendAt(new Date("2027-03-28T09:00:00Z"), 1).toISOString()).toBe("2027-03-27T10:00:00.000Z");
  });

  it("keeps the London day for an event just after midnight", () => {
    // Sun 4 Apr 2027 00:30 BST → Sun 28 Mar 00:30 GMT, before that night's
    // change. Seven 24-hour days back is 23:30 GMT on Saturday, the wrong day.
    expect(reminderSendAt(new Date("2027-04-03T23:30:00Z"), 7).toISOString()).toBe("2027-03-28T00:30:00.000Z");
  });

  it("is unchanged when no change falls between", () => {
    // Sat 27 Mar 2027 10:00 GMT → Sat 20 Mar 10:00 GMT: both before.
    expect(reminderSendAt(new Date("2027-03-27T10:00:00Z"), 7).toISOString()).toBe("2027-03-20T10:00:00.000Z");
    // Sat 10 Apr 2027 10:00 BST → Sat 3 Apr 10:00 BST: both after.
    expect(reminderSendAt(new Date("2027-04-10T09:00:00Z"), 7).toISOString()).toBe("2027-04-03T09:00:00.000Z");
  });
});

it("reminderSendAt carries an event's seconds through unchanged", () => {
  // A start built from `Date.now()` has seconds and milliseconds; with no
  // change between, the send is exactly seven 24-hour days earlier.
  const startsAt = new Date("2027-01-16T10:17:42.381Z");
  expect(reminderSendAt(startsAt, 7).getTime()).toBe(startsAt.getTime() - 7 * 86_400_000);
});
