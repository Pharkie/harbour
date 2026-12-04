import { describe, expect, it } from "vitest";

import {
  countdownSeconds,
  finishedSummary,
  formatRate,
  formatTimeLeft,
  isLive,
  progressFraction,
  ringFraction,
  ringLabel,
  secondsLeft,
  sendControls,
  sendSummary,
  type ActiveSend,
} from "../../src/lib/send-progress.js";

/**
 * The words and the arithmetic the office reads off the header ring.
 *
 * 🛑 THE STATE → CONTROLS MAPPING IS THE POINT OF THIS FILE. Every one of the
 * five controls is a conditional UPDATE in services/campaigns.ts with the
 * expected status in its WHERE clause — Pause claims `sending`, Resume claims
 * `paused`, Send now claims `starting` — so offering a button in the wrong
 * state produces an error message rather than an act. Those refusals are
 * asserted against the real service in
 * tests/integration/campaign-send-controls.integration.test.ts; what is asserted
 * here is that the widget never asks for one.
 */

const send = (over: Partial<ActiveSend> = {}): ActiveSend => ({
  id: "c1",
  subject: "Spring gathering",
  status: "sending",
  total: 680,
  sent: 412,
  failed: 0,
  queued: 268,
  cancelled: 0,
  startedAt: "2026-09-15T09:00:00.000Z",
  sendsAt: null,
  ratePerSec: 11.2,
  ...over,
});

describe("which controls each status offers", () => {
  it("counts down with Send now and Cancel, and no Pause", () => {
    // Pause is absent deliberately: `pauseCampaign` claims `status = 'sending'`,
    // so a Pause during the countdown could only ever answer "that send is not
    // running".
    expect(sendControls("starting")).toEqual({ sendNow: true, cancelBeforeSending: true, pause: false, resume: false, cancelRest: false });
  });

  it("offers Pause alone while sending", () => {
    // 🛑 NO CANCEL HERE. Cancelling is offered from `paused`, which makes the
    // office stop the send before deciding to abandon it — and a pause is free,
    // while the cancel it leads to settles every remaining row for good.
    expect(sendControls("sending")).toEqual({ sendNow: false, cancelBeforeSending: false, pause: true, resume: false, cancelRest: false });
  });

  it("offers Resume and Cancel the rest while paused", () => {
    expect(sendControls("paused")).toEqual({ sendNow: false, cancelBeforeSending: false, pause: false, resume: true, cancelRest: true });
  });

  it("offers nothing once a send has stopped", () => {
    // Including `cancelled`: "a cancelled send cannot be resumed" is enforced by
    // the service, and a Resume button on one would be a promise it refuses.
    for (const s of ["sent", "failed", "cancelled"] as const) {
      expect(Object.values(sendControls(s)).some(Boolean), `${s} offers a control`).toBe(false);
    }
  });

  it("knows which statuses are still moving", () => {
    expect(["starting", "sending", "paused"].map((s) => isLive(send({ status: s as ActiveSend["status"] })))).toEqual([true, true, true]);
    expect(["sent", "failed", "cancelled"].map((s) => isLive(send({ status: s as ActiveSend["status"] })))).toEqual([false, false, false]);
  });
});

describe("the countdown", () => {
  const now = Date.parse("2026-09-15T09:00:00.000Z");

  it("rounds up, so 23.4 seconds left reads as 24 rather than 23", () => {
    // Ceil, not floor: a countdown that shows 0 while a second still remains is
    // a countdown that says "gone" about something that can still be stopped.
    expect(countdownSeconds({ status: "starting", sendsAt: new Date(now + 23_400).toISOString() }, now)).toBe(24);
  });

  it("floors at zero rather than going negative when the drain is late", () => {
    expect(countdownSeconds({ status: "starting", sendsAt: new Date(now - 5_000).toISOString() }, now)).toBe(0);
  });

  it("is null in every status but starting", () => {
    // `sendsAt` is left on the row by `startCampaignNow` (it sets it to now), so
    // the status is what decides whether a countdown is running — not the
    // presence of the column.
    for (const s of ["sending", "paused", "sent", "failed", "cancelled"] as const) {
      expect(countdownSeconds({ status: s, sendsAt: new Date(now + 10_000).toISOString() }, now), s).toBeNull();
    }
  });

  it("is null when the row carries no sendsAt at all", () => {
    expect(countdownSeconds({ status: "starting", sendsAt: null }, now)).toBeNull();
  });
});

describe("the ring's arc", () => {
  const now = Date.parse("2026-09-15T09:00:00.000Z");

  /**
   * A row `elapsedMs` into a countdown of `totalMs`.
   *
   * 🛑 BOTH TIMESTAMPS, BECAUSE THE RING MEASURES THE SPAN BETWEEN THEM. The
   * wait is a setting — 0, 10, 30 or 60 seconds — so `ringFraction` reads the
   * length off `sendsAt - startedAt` rather than assuming one. A fixture with
   * `startedAt` at `now` and `sendsAt` 15 s ahead is not "half way through 30
   * seconds"; it is the first instant of a 15-second wait. The service stamps
   * `sent_at` and `sends_at` in one UPDATE, so a real row always has `startedAt`
   * in the past.
   */
  const counting = (elapsedMs: number, totalMs: number) =>
    send({
      status: "starting",
      startedAt: new Date(now - elapsedMs).toISOString(),
      sendsAt: new Date(now + (totalMs - elapsedMs)).toISOString(),
    });

  it("FILLS over the countdown, reaching full at the moment of dispatch", () => {
    // 🛑 THE RING FILLS. A draining ring reads as nothing happening, or as a
    // fault; a filling one reads as a timer running. The states are told apart by
    // colour (grey counting down, green sending) — see the ring component.
    expect(ringFraction(counting(0, 30_000), now)).toBeCloseTo(0, 1);
    expect(ringFraction(counting(15_000, 30_000), now)).toBeCloseTo(0.5, 1);
    expect(ringFraction(counting(30_000, 30_000), now)).toBe(1);
  });

  it("MEASURES the countdown rather than assuming 30 seconds", () => {
    // 🛑 THE ONE THING THAT BREAKS WHEN THE WAIT BECOMES A SETTING. Against a
    // hard-coded 30 s, a 60-second wait would fill to halfway and stop, and a
    // 10-second one would reach full in the first three seconds and sit there
    // — in both cases a dial that stops telling the truth at exactly the moment
    // somebody is watching it to decide whether to hit Cancel.
    expect(ringFraction(counting(5_000, 10_000), now)).toBeCloseTo(0.5, 2);
    expect(ringFraction(counting(9_000, 10_000), now)).toBeCloseTo(0.9, 2);
    expect(ringFraction(counting(30_000, 60_000), now)).toBeCloseTo(0.5, 2);
    expect(ringFraction(counting(45_000, 60_000), now)).toBeCloseTo(0.75, 2);
  });

  it("falls back to 30 seconds when the row cannot say how long the wait was", () => {
    // A null `startedAt` is not a state `sendCampaign` produces — but the widget
    // renders whatever /api/campaigns/active hands it, and an arc that throws
    // its hands up is worse than one drawn against the default.
    const noStart = send({ status: "starting", startedAt: null, sendsAt: new Date(now + 15_000).toISOString() });
    expect(ringFraction(noStart, now)).toBeCloseTo(0.5, 1);
  });

  it("does not run backwards when the countdown hands over to the send", () => {
    // The handover is the one moment a progress dial could visibly jump. The
    // countdown ends full; a send that has dispatched nothing starts empty. That
    // IS a reset, and it is the honest one — the ring stops measuring time and
    // starts measuring people. Pinned so nobody "fixes" it into a continuous
    // sweep that would misreport 0 of 624 as nearly done.
    const due = ringFraction(send({ status: "starting", sendsAt: new Date(now).toISOString() }), now);
    const justStarted = ringFraction(send({ status: "sending", sent: 0, queued: 624, total: 624 }), now);
    expect(due).toBe(1);
    expect(justStarted).toBe(0);
  });

  it("fills with settled recipients once sending", () => {
    expect(ringFraction(send({ total: 680, queued: 268 }), now)).toBeCloseTo(412 / 680, 5);
  });

  it("counts cancelled and failed rows as settled, so a stopped send does not leave the ring stuck", () => {
    // Settled ÷ total, not sent ÷ total. A send stopped at 412 of 680 has 268
    // cancelled rows and nothing queued — the ring belongs at the end, because
    // nothing more is going to happen.
    expect(progressFraction(send({ status: "cancelled", sent: 412, cancelled: 268, queued: 0 }))).toBe(1);
    expect(progressFraction(send({ status: "failed", sent: 0, failed: 680, queued: 0 }))).toBe(1);
  });

  it("does not divide by a zero total", () => {
    // The undo deletes the recipient rows, so a cancelled-during-countdown send
    // really does arrive here with total 0.
    expect(progressFraction(send({ status: "cancelled", total: 0, sent: 0, queued: 0 }))).toBe(0);
    expect(progressFraction(send({ status: "sent", total: 0, sent: 0, queued: 0 }))).toBe(1);
  });
});

describe("how long is left", () => {
  it("divides what is queued by the rate the sender is admitting at", () => {
    expect(secondsLeft({ queued: 268, ratePerSec: 11.2 })).toBe(24);
  });

  it("refuses to guess when the rate is unknown", () => {
    // 🛑 `ratePerSec` is null unless a drain is running in the process that
    // answered — paused, finished, or another box. Inventing a number from the
    // average so far would tell the office "about 20 seconds left" about a send
    // that is paused and will never finish on its own.
    expect(secondsLeft({ queued: 268, ratePerSec: null })).toBeNull();
    expect(secondsLeft({ queued: 268, ratePerSec: 0 })).toBeNull();
  });

  it("is zero when nothing is queued", () => {
    expect(secondsLeft({ queued: 0, ratePerSec: 11.2 })).toBe(0);
  });

  it("phrases the wait in fives, then in minutes", () => {
    expect(formatTimeLeft(3)).toBe("a few seconds left");
    expect(formatTimeLeft(24)).toBe("about 25 seconds left");
    expect(formatTimeLeft(62)).toBe("about 60 seconds left");
    expect(formatTimeLeft(95)).toBe("about 2 minutes left");
    expect(formatTimeLeft(60 * 6)).toBe("about 6 minutes left");
  });

  it("says the minute in the singular", () => {
    expect(formatTimeLeft(90)).toBe("about 2 minutes left");
    expect(formatTimeLeft(80)).toBe("about 80 seconds left");
    expect(formatTimeLeft(70 + 30)).toBe("about 2 minutes left");
  });

  it("states the pace in the office's words", () => {
    expect(formatRate(11.2)).toBe("11 a second");
    expect(formatRate(0.9)).toBe("0.9 a second");
    expect(formatRate(1)).toBe("1 a second");
  });
});

describe("the one line under the subject", () => {
  const now = Date.parse("2026-09-15T09:00:00.000Z");

  it("reads sent, rate and time left while a send is running", () => {
    expect(sendSummary(send(), now)).toBe("412 of 680 sent · 11 a second · about 25 seconds left");
  });

  it("counts down before anything has left", () => {
    expect(sendSummary(send({ status: "starting", sendsAt: new Date(now + 23_000).toISOString(), sent: 0, queued: 680 }), now)).toBe("Sending in 23 s");
  });

  it("says how many are still to go when paused, and drops the rate and the estimate", () => {
    // A paused send has no rate and no finish time. Carrying either over from
    // the last tick would be the widget telling the office a paused send is
    // still going to finish on its own.
    expect(sendSummary(send({ status: "paused", ratePerSec: null }), now)).toBe("412 of 680 sent · paused with 268 to go");
  });

  it("leaves out the parts it does not know rather than guessing", () => {
    expect(sendSummary(send({ ratePerSec: null }), now)).toBe("412 of 680 sent");
  });

  it("groups thousands, because four thousand members is the size this was built for", () => {
    expect(sendSummary(send({ total: 4000, sent: 1234, queued: 2766, ratePerSec: null }), now)).toBe("1,234 of 4,000 sent");
  });
});

describe("what a finished send says for its last minute on screen", () => {
  it("names the number it reached", () => {
    expect(finishedSummary(send({ status: "sent", sent: 680, queued: 0 }))).toBe("Sent to 680");
  });

  it("tells the countdown undo apart from a real cancellation", () => {
    // Cancelling during the countdown DELETES the recipient rows and returns the
    // campaign to a draft (services/campaigns.ts), so a zero total is exactly
    // what the undo looks like from here — and the office needs to be told the
    // draft is back, not that something was "cancelled".
    expect(finishedSummary(send({ status: "cancelled", total: 0, sent: 0, queued: 0, cancelled: 0 }))).toBe("Not sent — back in drafts");
  });

  it("reports BOTH numbers for a send stopped in flight", () => {
    // "412 sent, 268 not sent" is what happened. "Cancelled" on its own leaves
    // the office to guess whether anyone got it, which is the one thing they
    // need to know.
    expect(finishedSummary(send({ status: "cancelled", sent: 412, cancelled: 268, queued: 0 }))).toBe("Stopped — 412 sent, 268 not sent");
  });

  it("does not call a failure a send", () => {
    expect(finishedSummary(send({ status: "failed", sent: 0, failed: 680, queued: 0 }))).toBe("Nothing sent — the send failed");
    expect(finishedSummary(send({ status: "failed", sent: 12, failed: 668, queued: 0 }))).toBe("12 sent, 668 failed");
  });
});

describe("the ring's accessible name", () => {
  const now = Date.parse("2026-09-15T09:00:00.000Z");

  it("carries the whole state, because the arc is drawn rather than written", () => {
    expect(ringLabel([send()], now)).toBe("Spring gathering: 412 of 680 sent · 11 a second · about 25 seconds left — open for progress");
  });

  it("says how many when there is more than one", () => {
    expect(ringLabel([send(), send({ id: "c2" })], now)).toBe("2 email sends — open for progress");
  });
});

// `sendSummary` above is the widget's only prose, and it is tested in full.
