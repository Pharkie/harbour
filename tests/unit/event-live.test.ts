import { describe, expect, it } from "vitest";

import { isEventLive, liveAttendanceLabel } from "../../src/lib/event-live.js";

describe("isEventLive", () => {
  const start = new Date("2027-05-15T10:00:00Z");
  const end = new Date("2027-05-15T16:00:00Z");

  it("is live only within [start, end)", () => {
    expect(isEventLive(start, end, new Date("2027-05-15T09:59:00Z"))).toBe(false);
    expect(isEventLive(start, end, new Date("2027-05-15T10:00:00Z"))).toBe(true);
    expect(isEventLive(start, end, new Date("2027-05-15T13:00:00Z"))).toBe(true);
    expect(isEventLive(start, end, new Date("2027-05-15T16:00:00Z"))).toBe(false);
  });

  it("assumes a 2-hour window when there's no end time", () => {
    expect(isEventLive(start, null, new Date("2027-05-15T11:30:00Z"))).toBe(true);
    expect(isEventLive(start, null, new Date("2027-05-15T12:30:00Z"))).toBe(false);
  });
});

describe("live attendance label (homepage 'happening now')", () => {
  const NOW = new Date("2027-05-15T11:00:00Z");
  const fresh = new Date("2027-05-15T10:58:00Z");

  it("shows nothing below the threshold — 1 attendee is just the host", () => {
    expect(liveAttendanceLabel(1, fresh, NOW)).toBeNull();
    expect(liveAttendanceLabel(9, fresh, NOW)).toBeNull();
  });

  it("shows the count at or above the threshold", () => {
    expect(liveAttendanceLabel(10, fresh, NOW)).toBe("10 people attending");
    expect(liveAttendanceLabel(24, fresh, NOW)).toBe("24 people attending");
  });

  it("suppresses a stale count rather than publishing a number we don't trust", () => {
    // A dropped 'left' webhook would otherwise strand an inflated number on the
    // public homepage; falling back to the numberless phrasing is the honest failure.
    const stale = new Date("2027-05-15T10:00:00Z"); // an hour old
    expect(liveAttendanceLabel(24, stale, NOW)).toBeNull();
    expect(liveAttendanceLabel(24, null, NOW)).toBeNull();
  });

  it("shows nothing when there is no count at all", () => {
    expect(liveAttendanceLabel(null, fresh, NOW)).toBeNull();
  });
});
