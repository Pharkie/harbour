import { describe, expect, it } from "vitest";

import { longDayKey } from "../../src/lib/format.js";
import { isPageDate, newestFirst } from "../../src/lib/page-date.js";
import { hasUnpublishedChanges, parsePageContent } from "../../src/lib/site-blocks.js";

// A page's date: the News section. What is kept, how it reads, and the order a
// section lists its pages in.

describe("isPageDate", () => {
  it("accepts a real calendar day", () => {
    expect(isPageDate("2026-03-27")).toBe(true);
    expect(isPageDate("2024-02-29")).toBe(true);
  });

  it("refuses a day that is shaped right and does not exist", () => {
    expect(isPageDate("2026-02-30")).toBe(false);
    expect(isPageDate("2025-02-29")).toBe(false);
    expect(isPageDate("2026-13-01")).toBe(false);
  });

  it("refuses anything that is not the date input's own shape", () => {
    for (const v of ["27/03/2026", "2026-3-27", "2026-03-27T00:00:00Z", "", " 2026-03-27", null, undefined, 20260327]) {
      expect(isPageDate(v), String(v)).toBe(false);
    }
  });
});

describe("longDayKey", () => {
  it("prints a stored day in UK style, the day that was typed", () => {
    expect(longDayKey("2026-03-27")).toBe("27 March 2026");
    // The clocks change on 29 March 2026; a day either side of it is still
    // that day, because the key is never read as a London instant.
    expect(longDayKey("2026-03-29")).toBe("29 March 2026");
    expect(longDayKey("2026-10-25")).toBe("25 October 2026");
  });

  it("gives back a key that is not a day rather than 'Invalid Date'", () => {
    expect(longDayKey("not-a-day")).toBe("not-a-day");
  });
});

describe("newestFirst", () => {
  const p = (name: string, date: string | null) => ({ name, date });

  it("puts dated pages first, newest at the top, then the undated in the order they came", () => {
    const listed = newestFirst([
      p("Undated first", null),
      p("March", "2026-03-27"),
      p("Undated second", null),
      p("May", "2026-05-13"),
      p("November last year", "2025-11-15"),
    ]);
    expect(listed.map((x) => x.name)).toEqual(["May", "March", "November last year", "Undated first", "Undated second"]);
  });

  it("keeps the tree's order between two pages on the same day", () => {
    const listed = newestFirst([p("A", "2026-05-13"), p("B", "2026-05-13"), p("C", "2026-06-01")]);
    expect(listed.map((x) => x.name)).toEqual(["C", "A", "B"]);
  });

  it("leaves a section with no dates exactly as it was", () => {
    const hub = [p("Committee", null), p("Constitution", null), p("Policies", null)];
    expect(newestFirst(hub)).toEqual(hub);
  });

  it("does not reorder the list it was given", () => {
    const given = [p("Old", "2020-01-01"), p("New", "2026-01-01")];
    newestFirst(given);
    expect(given.map((x) => x.name)).toEqual(["Old", "New"]);
  });
});

describe("a page's date in its content", () => {
  const base = { title: "Submission", heading: "Submission", description: "", body: "<p>Words.</p>" };

  it("keeps a real day", () => {
    expect(parsePageContent({ ...base, date: "2026-03-27" }).date).toBe("2026-03-27");
  });

  it("drops a malformed or impossible day rather than storing it", () => {
    expect(parsePageContent({ ...base, date: "27/03/2026" })).not.toHaveProperty("date");
    expect(parsePageContent({ ...base, date: "2026-02-30" })).not.toHaveProperty("date");
    expect(parsePageContent({ ...base, date: 20260327 })).not.toHaveProperty("date");
  });

  it("reads a cleared date input as no date at all", () => {
    expect(parsePageContent({ ...base, date: "" })).not.toHaveProperty("date");
  });

  it("🛑 a page stored before dates existed does not report a change nobody made", () => {
    // The editor sends `date: ""` for an undated page; the stored copy has no
    // key. Those are the same page.
    expect(hasUnpublishedChanges({ ...base, date: "" }, base)).toBe(false);
  });

  it("a date set, changed or cleared IS a change to publish", () => {
    expect(hasUnpublishedChanges({ ...base, date: "2026-03-27" }, base)).toBe(true);
    expect(hasUnpublishedChanges({ ...base, date: "2026-03-28" }, { ...base, date: "2026-03-27" })).toBe(true);
    expect(hasUnpublishedChanges(base, { ...base, date: "2026-03-27" })).toBe(true);
  });
});
