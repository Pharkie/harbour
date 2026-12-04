import { describe, expect, it } from "vitest";

import { APP_SECTIONS_INFO, parseOfflineSections, pathIsOffline, sectionForPath, serialiseOfflineSections } from "../../src/lib/site-sections";

describe("which section owns a path", () => {
  it("claims the section's own page and everything under it", () => {
    expect(sectionForPath("/find-a-therapist")).toBe("directory");
    expect(sectionForPath("/find-a-therapist/jane-smith")).toBe("directory");
    expect(sectionForPath("/journal/issues/37-2")).toBe("journal");
    expect(sectionForPath("/events/annual-conference-2026")).toBe("events");
  });

  it("claims the section's API side door, which kept the machine-name prefix", () => {
    expect(sectionForPath("/api/directory/jane-smith/enquiry")).toBe("directory");
  });

  it("does NOT claim a page that merely starts with the same letters", () => {
    // /find-a-therapist-guidance would be an ordinary editable page. Taking the
    // directory offline must not take it with it.
    expect(sectionForPath("/find-a-therapist-guidance")).toBeNull();
    expect(sectionForPath("/journalism")).toBeNull();
  });

  it("does NOT claim the old path — the middleware 302 owns that spelling", () => {
    expect(sectionForPath("/directory")).toBeNull();
  });

  it("ignores case and stray slashes, like the rest of the route rules", () => {
    expect(sectionForPath("Find-a-therapist/")).toBe("directory");
    expect(sectionForPath("//JOURNAL//issues")).toBe("journal");
  });

  it("leaves ordinary pages alone", () => {
    for (const p of ["/about", "/", "/constitution", "/contact"]) expect(sectionForPath(p)).toBeNull();
  });
});

describe("reading the stored setting", () => {
  it("round-trips through serialise and parse", () => {
    expect(parseOfflineSections(serialiseOfflineSections(["journal", "directory"]))).toEqual(["directory", "journal"]);
  });

  it("treats nothing stored as everything online", () => {
    for (const v of [null, undefined, "", "  "]) expect(parseOfflineSections(v)).toEqual([]);
  });

  it("🛑 FAILS OPEN on unreadable configuration", () => {
    // A broken setting must not take the public site down. A section is offline
    // only because somebody said so — never because a value could not be read.
    for (const v of ["not json", "{}", "null", '"directory"', "[[]]"]) expect(parseOfflineSections(v)).toEqual([]);
  });

  it("drops a key nobody recognises, rather than trusting stored text", () => {
    expect(parseOfflineSections('["directory","membership","",null]')).toEqual(["directory"]);
    expect(serialiseOfflineSections(["directory", "nonsense" as never])).toBe('["directory"]');
  });

  it("de-duplicates, so a double-click cannot make a section doubly offline", () => {
    expect(parseOfflineSections('["events","events"]')).toEqual(["events"]);
  });
});

describe("refusing a path", () => {
  it("refuses the section and its children when it is offline", () => {
    expect(pathIsOffline("/find-a-therapist/jane", ["directory"])).toBe(true);
    expect(pathIsOffline("/find-a-therapist", ["directory"])).toBe(true);
  });

  it("serves everything else, including the other sections", () => {
    expect(pathIsOffline("/journal", ["directory"])).toBe(false);
    expect(pathIsOffline("/about", ["directory", "events", "journal"])).toBe(false);
  });
});

describe("what the admin is told", () => {
  it("says what a visitor loses, for every section", () => {
    // The screen has to name the consequence: "hide the journal" and "no DOI
    // resolves to a live page any more" are the same click and very different
    // decisions.
    for (const s of APP_SECTIONS_INFO) {
      expect(s.consequence.length, `${s.key} lists no consequences`).toBeGreaterThan(0);
      for (const line of s.consequence) expect(line.trim(), `${s.key} has an empty line`).toBeTruthy();
      expect(s.label).toBeTruthy();
      expect(s.path.startsWith("/")).toBe(true);
    }
  });
});
