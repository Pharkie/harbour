import { describe, expect, it } from "vitest";

import {
  MEMBER_EVENT_ACTIVITY_KINDS,
  adminEventHref,
  assembleMemberEventActivity,
  memberEventActivityLabel,
  type MemberEventActivityRow,
} from "../../src/lib/member-activity.js";

// Spec §2's profile activity history, assembled. The service's job is one query;
// EVERY judgement about what a row means is here, in a pure function, so the
// cases that matter — a place held but never used, a booking cancelled, a
// conference that has not happened yet — are tested rather than waited for.

const NOW = new Date("2026-09-23T12:00:00Z");
const PAST = new Date("2026-05-01T10:00:00Z");
const FUTURE = new Date("2026-12-01T10:00:00Z");

const row = (over: Partial<MemberEventActivityRow>): MemberEventActivityRow => ({
  refId: "r1",
  eventId: "e1",
  title: "Spring seminar",
  startsAt: PAST,
  endsAt: null,
  source: "ticket",
  role: "",
  attended: false,
  attendedAt: null,
  bookedAt: null,
  cancelledAt: null,
  ...over,
});

describe("member event activity — the words", () => {
  it("names every kind it can produce", () => {
    for (const kind of MEMBER_EVENT_ACTIVITY_KINDS) expect(memberEventActivityLabel(kind)).toBeTruthy();
  });

  it("takes the two role words from the roles list rather than repeating them", () => {
    expect(memberEventActivityLabel("speaker")).toBe("speaker");
    expect(memberEventActivityLabel("host")).toBe("host");
  });

  it("says what was cancelled", () => {
    // 🛑 Not "cancelled". Beside an event title that reads as the EVENT having
    // been called off, which is a different fact and a different phone call.
    expect(memberEventActivityLabel("cancelled")).toBe("booking cancelled");
  });

  it("points a row at the event", () => {
    expect(adminEventHref("7e1c8e4a-0000-4000-8000-000000000001")).toBe("/admin/events/7e1c8e4a-0000-4000-8000-000000000001");
  });
});

describe("member event activity — what a row means", () => {
  it("reads a speaker link as speaker, on the event's own date", () => {
    const [a] = assembleMemberEventActivity([row({ source: "role", role: "speaker", startsAt: FUTURE })], NOW);
    expect(a).toMatchObject({ kind: "speaker", at: FUTURE, detail: "Spring seminar · speaker" });
  });

  it("reads a host link as host", () => {
    const [a] = assembleMemberEventActivity([row({ source: "role", role: "host" })], NOW);
    expect(a).toMatchObject({ kind: "host", detail: "Spring seminar · host" });
  });

  it("falls back to speaker if the stored role is not one we know", () => {
    const [a] = assembleMemberEventActivity([row({ source: "role", role: "chair" })], NOW);
    expect(a?.kind).toBe("speaker");
  });

  it("reads an organiser link as organised", () => {
    const [a] = assembleMemberEventActivity([row({ source: "organiser" })], NOW);
    expect(a).toMatchObject({ kind: "organised", detail: "Spring seminar · organised" });
  });

  it("reads a ticked place as attended, on the event's date rather than the day of the tick", () => {
    // Ticked a fortnight after the event. The member was in the room on 1 May.
    const [a] = assembleMemberEventActivity([row({ attended: true, attendedAt: new Date("2026-05-15T16:30:00Z") })], NOW);
    expect(a).toMatchObject({ kind: "attended", at: PAST, detail: "Spring seminar · attended" });
  });

  it("dates an unmarked place by the event, before and after the CPD certificates are opened", () => {
    // 🛑 Opening the event's CPD certificates stamps THAT day on every undecided
    // place (`materializeAttendanceDefaults`). The row must not move when it does.
    const before = assembleMemberEventActivity([row({ attended: false, attendedAt: null })], NOW);
    const after = assembleMemberEventActivity([row({ attended: true, attendedAt: NOW })], NOW);
    expect(before[0]).toMatchObject({ kind: "attended", at: PAST });
    expect(after[0]).toMatchObject({ kind: "attended", at: PAST });
  });

  it("reads a past place nobody marked as attended, as the event's register does", () => {
    // 🛑 The stored flag is only brought into line when somebody opens the
    // event's CPD certificates, so a past place nobody marked holds
    // `attended = false, attendedAt = null`. The Attendees tab counts it as
    // Attended; reading the column alone would say "booked".
    const booked = new Date("2026-04-02T09:00:00Z");
    const [a] = assembleMemberEventActivity([row({ attended: false, attendedAt: null, bookedAt: booked })], NOW);
    expect(a).toMatchObject({ kind: "attended", at: PAST, detail: "Spring seminar · attended" });
  });

  it("reads a past place marked as a no-show as booked, on the day it was booked", () => {
    const booked = new Date("2026-04-02T09:00:00Z");
    const [a] = assembleMemberEventActivity([row({ attended: false, attendedAt: new Date("2026-05-01T16:30:00Z"), bookedAt: booked })], NOW);
    expect(a).toMatchObject({ kind: "booked", at: booked, detail: "Spring seminar · booked" });
  });

  it("reads an unmarked place on a future event as booked", () => {
    const [a] = assembleMemberEventActivity([row({ startsAt: FUTURE, attended: false, attendedAt: null, bookedAt: PAST })], NOW);
    expect(a).toMatchObject({ kind: "booked", at: PAST, detail: "Spring seminar · booked" });
  });

  it("does not presume attendance at an event still running: over means its END", () => {
    // A two-day conference on its first afternoon. The register is still a room
    // to prepare, not attendance to mark, and this row agrees with it.
    const started = new Date("2026-09-23T09:00:00Z");
    const ends = new Date("2026-09-24T17:00:00Z");
    const [a] = assembleMemberEventActivity([row({ startsAt: started, endsAt: ends, attended: false, attendedAt: null, bookedAt: PAST })], NOW);
    expect(a?.kind).toBe("booked");
  });

  it("counts a tick whenever it was made, as the register does", () => {
    const starts = new Date(NOW);
    const [a] = assembleMemberEventActivity([row({ startsAt: starts, attended: true, attendedAt: starts })], NOW);
    expect(a?.kind).toBe("attended");
  });

  it("lets a cancellation beat both, and dates the row from the cancellation", () => {
    const cancelled = new Date("2026-04-20T11:00:00Z");
    const [a] = assembleMemberEventActivity([row({ attended: true, attendedAt: PAST, bookedAt: PAST, cancelledAt: cancelled })], NOW);
    expect(a).toMatchObject({ kind: "cancelled", at: cancelled, detail: "Spring seminar · booking cancelled" });
  });
});

describe("member event activity — the date on each row is the day it happened", () => {
  // Every date below is distinct, so a row dated by the wrong one of them fails
  // on its own line.
  const EVENT = new Date("2026-05-01T10:00:00Z");
  const BOOKED = new Date("2026-03-10T09:00:00Z");
  const CANCELLED = new Date("2026-04-02T14:00:00Z");
  const TICKED = new Date("2026-05-20T11:00:00Z");
  const EVENT_AHEAD = new Date("2026-12-01T10:00:00Z");

  const cases: [string, Partial<MemberEventActivityRow>, string, Date][] = [
    ["booked: the day the member booked", { startsAt: EVENT_AHEAD, bookedAt: BOOKED }, "booked", BOOKED],
    ["cancelled: the day they cancelled", { startsAt: EVENT, bookedAt: BOOKED, cancelledAt: CANCELLED }, "cancelled", CANCELLED],
    ["attended, ticked: the event's date", { startsAt: EVENT, bookedAt: BOOKED, attended: true, attendedAt: TICKED }, "attended", EVENT],
    ["attended, never marked: the event's date", { startsAt: EVENT, bookedAt: BOOKED }, "attended", EVENT],
    ["speaker: the event's date", { source: "role", role: "speaker", startsAt: EVENT }, "speaker", EVENT],
    ["host: the event's date", { source: "role", role: "host", startsAt: EVENT }, "host", EVENT],
    ["organised: the event's date", { source: "organiser", startsAt: EVENT }, "organised", EVENT],
  ];

  it.each(cases)("%s", (_name, over, kind, at) => {
    const [a] = assembleMemberEventActivity([row(over)], NOW);
    expect(a).toMatchObject({ kind, at });
  });

  it("covers every kind", () => {
    expect(new Set(cases.map(([, , kind]) => kind))).toEqual(new Set(MEMBER_EVENT_ACTIVITY_KINDS));
  });
});

describe("member event activity — the order", () => {
  it("puts the newest first, whatever order the query returned", () => {
    const rows = [
      row({ refId: "a", title: "Old talk", source: "role", role: "speaker", startsAt: new Date("2019-03-01T10:00:00Z") }),
      row({ refId: "b", title: "Conference", source: "role", role: "host", startsAt: new Date("2026-11-01T10:00:00Z") }),
      row({ refId: "c", title: "Workshop", attended: true, attendedAt: new Date("2026-06-01T10:00:00Z") }),
    ];
    expect(assembleMemberEventActivity(rows, NOW).map((a) => a.title)).toEqual(["Conference", "Workshop", "Old talk"]);
  });

  it("orders two facts about one day the same way every time", () => {
    const same = new Date("2026-06-01T10:00:00Z");
    const rows = [
      row({ refId: "zz", title: "Conference", source: "role", role: "host", startsAt: same }),
      row({ refId: "aa", title: "Conference", source: "organiser", startsAt: same }),
    ];
    const once = assembleMemberEventActivity(rows, NOW).map((a) => a.refId);
    const again = assembleMemberEventActivity([...rows].reverse(), NOW).map((a) => a.refId);
    expect(once).toEqual(["aa", "zz"]);
    expect(again).toEqual(once);
  });

  it("gives back nothing for a member with nothing", () => {
    expect(assembleMemberEventActivity([], NOW)).toEqual([]);
  });
});
