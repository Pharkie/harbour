import { describe, expect, it } from "vitest";

import { buildIcs, foldLine, icalEscape, icalUtc } from "../../src/lib/ical.js";

describe("ical", () => {
  it("formats a UTC date-time", () => {
    expect(icalUtc(new Date("2027-05-15T10:05:09Z"))).toBe("20270515T100509Z");
  });

  it("escapes TEXT special characters", () => {
    expect(icalEscape("A, B; C \\ D\nE")).toBe("A\\, B\\; C \\\\ D\\nE");
  });

  it("keeps a title with a bare CR, an LF or a CRLF on its own line", () => {
    const ics = buildIcs([{ uid: "e1", start: new Date("2027-05-15T10:00:00Z"), title: "Seminar\rATTENDEE:a@example.org\nURL:https://example.org\r\nX: y" }], { prodId: "-//Example//Harbour//EN", calName: "Events", now: new Date("2027-01-01T00:00:00Z") });
    const lines = ics.split("\r\n");
    expect(lines).toContain("SUMMARY:Seminar\\nATTENDEE:a@example.org\\nURL:https://example.org\\nX: y");
    expect(lines.some((l) => l.startsWith("ATTENDEE") || l.startsWith("URL:https://example.org"))).toBe(false);
    expect(ics.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
  });

  it("folds long lines at 75 octets with a leading-space continuation", () => {
    const long = "SUMMARY:" + "x".repeat(100);
    const folded = foldLine(long);
    const parts = folded.split("\r\n");
    expect(parts.length).toBeGreaterThan(1);
    expect(Buffer.byteLength(parts[0]!, "utf8")).toBeLessThanOrEqual(75);
    expect(parts[1]!.startsWith(" ")).toBe(true);
    // Unfolding (drop CRLF + the one leading space) restores the original.
    expect(parts.map((p, i) => (i === 0 ? p : p.slice(1))).join("")).toBe(long);
  });

  it("builds a valid VCALENDAR with a VEVENT per item", () => {
    const ics = buildIcs(
      [
        { uid: "abc@sea", start: new Date("2027-05-15T10:00:00Z"), end: new Date("2027-05-15T16:00:00Z"), title: "Anxiety, a workshop", location: "The Foundry, London", url: "https://x/events/anxiety", description: "A day on anxiety." },
        { uid: "def@sea", start: new Date("2027-06-01T18:30:00Z"), end: null, title: "Reading group" },
      ],
      { prodId: "-//Example//Harbour//EN", calName: "Society events", now: new Date("2027-01-01T00:00:00Z") },
    );
    expect(ics.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(ics.trimEnd().endsWith("END:VCALENDAR")).toBe(true);
    expect((ics.match(/BEGIN:VEVENT/g) ?? []).length).toBe(2);
    expect(ics).toContain("DTSTART:20270515T100000Z");
    expect(ics).toContain("DTEND:20270515T160000Z");
    expect(ics).toContain("SUMMARY:Anxiety\\, a workshop");
    expect(ics).toContain("UID:abc@sea");
    // The date-less-ended event omits DTEND.
    const second = ics.slice(ics.indexOf("UID:def@sea"));
    expect(second).not.toContain("DTEND");
    // CRLF line endings throughout.
    expect(ics.includes("\r\n")).toBe(true);
  });
});
