import { describe, expect, it } from "vitest";

import { endMatterCounts, isStale, statusOf } from "../../src/services/archive-checker.js";

// Pure derivation rules from the Archive Checker service. The query functions
// hit the DB and are exercised by the e2e spec; this pins the status logic
// (latest review → approved / reported / unchecked, approval invalidation)
// and the end-matter counting the review screen shows.

describe("statusOf", () => {
  it("is unchecked with no review history", () => {
    expect(statusOf(null, false)).toBe("unchecked");
  });

  it("maps the latest decision", () => {
    expect(statusOf("approved", false)).toBe("approved");
    expect(statusOf("needs_fix", false)).toBe("reported");
    expect(statusOf("deferred", false)).toBe("reported");
  });

  it("puts recheck back in the unchecked pool", () => {
    expect(statusOf("recheck", false)).toBe("unchecked");
  });

  it("invalidates a stale approval back to unchecked", () => {
    expect(statusOf("approved", true)).toBe("unchecked");
  });
});

describe("isStale", () => {
  it("flags an approval whose hash no longer matches the body", () => {
    expect(isStale("approved", "aaa", "bbb")).toBe(true);
    expect(isStale("approved", "aaa", null)).toBe(true);
  });

  it("flags an approval made with no body once a body appears (PDF-only article gains HTML)", () => {
    expect(isStale("approved", null, "bbb")).toBe(true);
  });

  it("does not flag matching approvals (including still-no-body)", () => {
    expect(isStale("approved", "aaa", "aaa")).toBe(false);
    expect(isStale("approved", null, null)).toBe(false);
  });

  it("only approvals invalidate (a report stands whatever the body does)", () => {
    expect(isStale("needs_fix", "aaa", "bbb")).toBe(false);
    expect(isStale(null, "aaa", "bbb")).toBe(false);
  });
});

describe("endMatterCounts", () => {
  it("returns zeros for empty or unmarked bodies", () => {
    expect(endMatterCounts(null)).toEqual({ notes: 0, bios: 0, provenance: 0 });
    expect(endMatterCounts("<p>plain article</p>")).toEqual({ notes: 0, bios: 0, provenance: 0 });
  });

  it("counts items inside the jats wrapper divs (li for notes, p for bios/provenance)", () => {
    const body = [
      `<p>Body text with a stray <li>list item</li> that must not count.</p>`,
      `<div class="jats-notes"><ol><li>note one</li><li>note two</li></ol></div>`,
      `<div class="jats-bios"><p>First bio.</p><p>Second bio.</p></div>`,
      `<div class="jats-provenance"><p>Presented at the Society's conference.</p></div>`,
    ].join("");
    expect(endMatterCounts(body)).toEqual({ notes: 2, bios: 2, provenance: 1 });
  });

  it("sums repeated wrappers", () => {
    const body = `<div class="jats-notes"><li>a</li></div><div class="x jats-notes y"><li>b</li></div>`;
    expect(endMatterCounts(body)).toEqual({ notes: 2, bios: 0, provenance: 0 });
  });
});
