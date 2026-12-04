import { describe, expect, it } from "vitest";

import { canSeeRecording, isRecordingVisibility, RECORDING_VISIBILITIES, recordingHost, type RecordingVisibility, type ViewerRights } from "../../src/lib/recordings.js";

// The two levels against the three kinds of viewer, written out rather than
// derived from the implementation. The service applying it against a real
// database is tests/integration/event-recordings.integration.test.ts.

const NO_RIGHTS: ViewerRights = { staff: false, member: false };
const MEMBER: ViewerRights = { staff: false, member: true };
const STAFF: ViewerRights = { staff: true, member: false };

describe("canSeeRecording", () => {
  const cases: [RecordingVisibility, ViewerRights, string, boolean][] = [
    ["members", NO_RIGHTS, "signed out", false],
    ["members", MEMBER, "member", true],
    ["members", STAFF, "staff", true],
    ["public", NO_RIGHTS, "signed out", true],
    ["public", MEMBER, "member", true],
    ["booked", NO_RIGHTS, "signed out", false],
    ["booked", MEMBER, "member who did not book", false],
    ["booked", STAFF, "staff", true],
  ];

  for (const [visibility, rights, who, expected] of cases) {
    it(`${visibility}: ${who} ${expected ? "can" : "cannot"} watch`, () => {
      expect(canSeeRecording(visibility, rights)).toBe(expected);
    });
  }

  it("lets a booker watch a booked recording, member or not", () => {
    expect(canSeeRecording("booked", NO_RIGHTS, true)).toBe(true);
    expect(canSeeRecording("members", NO_RIGHTS, true)).toBe(false);
  });

  it("offers only the three levels", () => {
    expect([...RECORDING_VISIBILITIES]).toEqual(["members", "booked", "public"]);
    expect(isRecordingVisibility("attendees")).toBe(false);
    expect(isRecordingVisibility("private")).toBe(false);
  });
});

describe("recordingHost", () => {
  it("names the host so a reader knows where a link goes", () => {
    expect(recordingHost("https://us02web.zoom.us/rec/share/abc")).toBe("us02web.zoom.us");
    expect(recordingHost("https://www.youtube.com/watch?v=abc")).toBe("youtube.com");
  });

  it("returns null rather than throwing on rubbish", () => {
    expect(recordingHost("not a url")).toBeNull();
  });
});
