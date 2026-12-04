import { describe, expect, it } from "vitest";

import { certificatePool, eventHasPassed, eventSaleOver, isOwnSeat, ticketAttended, zoomRecordDecides } from "../../src/lib/event-attendance.js";

// THE ONE RULE for "did this place count as attended?" The register, the CPD
// certificates, the renewal pre-fill and the member's history all call it, so
// every case the Society acts on is pinned here once.

const NOW = new Date("2026-09-24T12:00:00Z");
const PAST = { startsAt: new Date("2026-07-22T17:30:00Z"), endsAt: new Date("2026-07-22T19:00:00Z") };
const FUTURE = { startsAt: new Date("2026-11-11T10:00:00Z"), endsAt: new Date("2026-11-11T12:00:00Z") };
/** A two-day conference, on the afternoon of its first day. */
const RUNNING = { startsAt: new Date("2026-09-24T09:00:00Z"), endsAt: new Date("2026-09-25T17:00:00Z") };

const undecided = { attended: false, attendedAt: null, cancelledAt: null };
const ticked = { attended: true, attendedAt: new Date("2026-07-22T18:00:00Z"), cancelledAt: null };
const noShow = { attended: false, attendedAt: new Date("2026-07-23T09:00:00Z"), cancelledAt: null };

describe("eventHasPassed", () => {
  it("is over once its END is behind us", () => {
    expect(eventHasPassed(PAST, NOW)).toBe(true);
    expect(eventHasPassed(FUTURE, NOW)).toBe(false);
  });

  it("is not over while it is still running", () => {
    expect(eventHasPassed(RUNNING, NOW)).toBe(false);
  });

  it("falls back to the start when there is no end", () => {
    expect(eventHasPassed({ startsAt: PAST.startsAt, endsAt: null }, NOW)).toBe(true);
    expect(eventHasPassed({ startsAt: NOW, endsAt: null }, NOW)).toBe(false);
  });
});

describe("ticketAttended", () => {
  it("counts a past place nobody marked: the default-on-pass, applied on read", () => {
    // The stored flag can still be false because nobody has opened the event's
    // certificates yet, so the member record's history must not read it alone.
    expect(ticketAttended(undecided, PAST, NOW)).toBe(true);
  });

  it("does not presume attendance before the event is over", () => {
    expect(ticketAttended(undecided, FUTURE, NOW)).toBe(false);
    expect(ticketAttended(undecided, RUNNING, NOW)).toBe(false);
  });

  it("lets an explicit decision stand, either way", () => {
    expect(ticketAttended(ticked, PAST, NOW)).toBe(true);
    expect(ticketAttended(ticked, RUNNING, NOW)).toBe(true);
    expect(ticketAttended(noShow, PAST, NOW)).toBe(false);
  });

  it("never counts a cancelled place, however the flags read", () => {
    // Undecided and past would otherwise count, offering a member who gave
    // their place back the event's certificate.
    const cancelledAt = new Date("2026-07-10T09:40:00Z");
    expect(ticketAttended({ ...undecided, cancelledAt }, PAST, NOW)).toBe(false);
    expect(ticketAttended({ ...ticked, cancelledAt }, PAST, NOW)).toBe(false);
  });
});

describe("isOwnSeat", () => {
  // `member_id` is the person in the place: a guest's place carries the
  // guest's own id, never the booker's.
  it("is anybody's place that has a person on it, and nobody's that has none", () => {
    expect(isOwnSeat({ memberId: "m1" })).toBe(true);
    expect(isOwnSeat({ memberId: null })).toBe(false);
  });
});

describe("certificatePool", () => {
  const seat = (over: Partial<{ memberId: string | null; ownSeat: boolean; attended: boolean; cancelledAt: string | null; certificateIssued: boolean; name: string }>) => ({
    memberId: "m1",
    ownSeat: true,
    attended: true,
    cancelledAt: null,
    certificateIssued: false,
    name: "",
    ...over,
  });

  it("certificates the booker once, and counts the guests who came as uncertifiable", () => {
    const pool = certificatePool([
      seat({ name: "Ada Booker" }),
      seat({ ownSeat: false, name: "Bo Guest" }),
      seat({ ownSeat: false, name: "Cy Guest", attended: false }),
    ]);
    expect(pool.due.map((a) => a.name)).toEqual(["Ada Booker"]);
    expect(pool.uncertifiable).toBe(1);
  });

  it("owes the booker nothing for a guest who came in their place", () => {
    const pool = certificatePool([seat({ name: "Ada Booker", attended: false }), seat({ ownSeat: false, name: "Bo Guest" })]);
    expect(pool.due).toEqual([]);
    expect(pool.uncertifiable).toBe(1);
  });

  it("leaves out a cancelled place, and anybody already sent one", () => {
    const pool = certificatePool([
      seat({ memberId: "m1", cancelledAt: "2026-07-01T09:00:00Z" }),
      seat({ memberId: "m2", certificateIssued: true }),
      seat({ memberId: "m3", name: "Due" }),
      seat({ memberId: "m3", name: "Due again, second booking" }),
    ]);
    expect(pool.due.map((a) => a.name)).toEqual(["Due"]);
    expect(pool.uncertifiable).toBe(0);
  });
});

describe("ticketAttended on an online event with Harbour's Zoom meeting", () => {
  const ZOOM_PAST = { ...PAST, zoomConnected: true };
  it("does NOT count an undecided place, however long ago it ended", () => {
    expect(ticketAttended(undecided, ZOOM_PAST, NOW)).toBe(false);
  });
  it("counts a tick (Zoom's report writes one, and so does staff) and honours an untick", () => {
    expect(ticketAttended(ticked, ZOOM_PAST, NOW)).toBe(true);
    expect(ticketAttended(noShow, ZOOM_PAST, NOW)).toBe(false);
  });
  it("a cancelled place never counts", () => {
    expect(ticketAttended({ ...ticked, cancelledAt: new Date() }, ZOOM_PAST, NOW)).toBe(false);
  });
  it("every other event keeps the default-on-pass", () => {
    expect(ticketAttended(undecided, { ...PAST, zoomConnected: false }, NOW)).toBe(true);
    expect(ticketAttended(undecided, PAST, NOW)).toBe(true);
  });
});

describe("zoomRecordDecides", () => {
  const READ = { format: "online", onlinePlatform: "zoom", zoomMeetingId: "1", zoomReportReadAt: new Date() };
  it("an online event on Zoom whose meeting Harbour created and whose report has been read", () => {
    expect(zoomRecordDecides(READ)).toBe(true);
  });
  it("not until the report has been read", () => {
    expect(zoomRecordDecides({ ...READ, zoomReportReadAt: null })).toBe(false);
  });
  it("not once the event is set to another platform, even after the start", () => {
    expect(zoomRecordDecides({ ...READ, onlinePlatform: "teams" })).toBe(false);
    expect(zoomRecordDecides({ ...READ, onlinePlatform: null })).toBe(false);
  });
  it("not without Harbour's meeting, nor for hybrid or in-person events", () => {
    expect(zoomRecordDecides({ ...READ, zoomMeetingId: null })).toBe(false);
    expect(zoomRecordDecides({ ...READ, format: "hybrid" })).toBe(false);
    expect(zoomRecordDecides({ ...READ, format: "in_person" })).toBe(false);
  });
});

describe("when tickets stop selling", () => {
  const START = new Date("2026-09-24T10:00:00Z");
  it("is the END where there is one", () => {
    const ev = { startsAt: START, endsAt: new Date("2026-09-24T12:00:00Z") };
    expect(eventSaleOver(ev, new Date("2026-09-24T11:59:00Z"))).toBe(false);
    expect(eventSaleOver(ev, new Date("2026-09-24T12:00:00Z"))).toBe(true);
  });
  it("is two hours after the start where there is no end", () => {
    const ev = { startsAt: START, endsAt: null };
    expect(eventSaleOver(ev, new Date("2026-09-24T11:59:00Z"))).toBe(false);
    expect(eventSaleOver(ev, new Date("2026-09-24T12:00:00Z"))).toBe(true);
  });
});
