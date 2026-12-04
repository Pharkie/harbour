import { describe, expect, it } from "vitest";

import {
  FAILURES_BEFORE_EMAIL,
  hostOf,
  nextFailureCount,
  shouldNotify,
  websiteCheckLine,
  websiteCheckLineFor,
  websiteOutcome,
} from "../../src/lib/website-check.js";

// The monthly link-check's judgement, with no network in it.
//
// The rule these tests actually protect is the one that decides whether a
// therapist gets an email saying their working website is broken. Every case
// below is a status a real host answers with, and getting `blocked` wrong is
// worse than getting `broken` wrong: a missed dead link costs the Society a
// click, a false accusation costs a member an afternoon.

describe("websiteOutcome", () => {
  it("is broken only where the link checker says broken", () => {
    for (const o of ["not_found", "server_error", "timeout", "unreachable"] as const) expect(websiteOutcome(o), o).toBe("broken");
    expect(websiteOutcome("ok")).toBe("ok");
    expect(websiteOutcome("redirected")).toBe("ok");
  });

  it("🛑 keeps a refusal aimed at us, a Cloudflare challenge included, as blocked, never broken", () => {
    expect(websiteOutcome("bot_protected")).toBe("blocked");
  });
});

describe("hostOf", () => {
  it("lowercases the host and survives a URL that will not parse", () => {
    expect(hostOf("https://Example.CO.uk/therapy")).toBe("example.co.uk");
    expect(hostOf("not a url")).toBe("");
  });
});

describe("the two-consecutive-failures rule", () => {
  it("counts only consecutive breaks, and any other outcome clears the run", () => {
    expect(nextFailureCount(0, "broken")).toBe(1);
    expect(nextFailureCount(1, "broken")).toBe(2);
    expect(nextFailureCount(3, "ok")).toBe(0);
    // 🛑 `blocked` clears it too. A site behind bot protection would otherwise
    // accumulate a failure a month and email the member on the second one.
    expect(nextFailureCount(1, "blocked")).toBe(0);
  });

  it("says nothing after one failure, and once after the second", () => {
    expect(shouldNotify({ outcome: "broken", consecutiveFailures: 1, notifiedAt: null })).toBe(false);
    expect(shouldNotify({ outcome: "broken", consecutiveFailures: FAILURES_BEFORE_EMAIL, notifiedAt: null })).toBe(true);
  });

  it("does not send a second time while the address stays broken", () => {
    expect(shouldNotify({ outcome: "broken", consecutiveFailures: 7, notifiedAt: new Date("2026-03-02T06:00:00Z") })).toBe(false);
  });

  it("never notifies about an address that is answering, however it is counted", () => {
    expect(shouldNotify({ outcome: "ok", consecutiveFailures: 9, notifiedAt: null })).toBe(false);
    expect(shouldNotify({ outcome: "blocked", consecutiveFailures: 9, notifiedAt: null })).toBe(false);
  });
});

describe("the line both screens show", () => {
  const at = new Date("2026-07-14T09:00:00Z");

  it("names the date and what was found", () => {
    expect(websiteCheckLine({ lastCheckedAt: at, outcome: "ok" })).toBe("Checked 14 Jul 2026 · OK");
    expect(websiteCheckLine({ lastCheckedAt: at, outcome: "broken" })).toBe("Checked 14 Jul 2026 · not answering");
    // A site that merely turned our request away reads as checked and fine —
    // the distinction matters to the job, not to a reader.
    expect(websiteCheckLine({ lastCheckedAt: at, outcome: "blocked" })).toBe("Checked 14 Jul 2026 · OK");
  });

  it("reads the same off a view that has crossed the wire as JSON", () => {
    expect(websiteCheckLineFor({ url: "https://x.test", outcome: "ok", lastCheckedAt: at.toISOString() })).toBe("Checked 14 Jul 2026 · OK");
  });
});
