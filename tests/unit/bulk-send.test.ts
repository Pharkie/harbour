import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SesFailure } from "../../src/services/ses.js";

/**
 * `services/bulk-send.ts` — the sender every list send goes through.
 *
 * 🛑 NO REAL AWS, EVER, AND NO REAL WAITING EITHER. Only the two functions that
 * would touch the network are mocked (`isSesConfigured`, `sesSendRate`); the
 * classifier below is the REAL one, because a test of our own idea of an SES
 * error response proves nothing. Time is a `Clock` the sender accepts, so the
 * 31 seconds of backoff five attempts can span costs the suite nothing.
 *
 * Two things a serial loop with a fixed sleep gets wrong, and these tests pin:
 * it cannot reach the rate it is aimed at (the sleep ignores the ~100 ms call
 * inside it), and an SES throttle written to the row as `failed` is a member
 * who never got the email, with no retry and no trace.
 */

const { isSesConfigured, sesSendRate } = vi.hoisted(() => ({
  isSesConfigured: vi.fn(() => true),
  sesSendRate: vi.fn(async (): Promise<number | null> => 14),
}));

vi.mock("../../src/services/ses.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/services/ses.js")>()),
  isSesConfigured,
  sesSendRate,
}));

const { BULK_CONCURRENCY, BULK_MAX_ATTEMPTS, RateLimiter, bulkRatePerSec, bulkSend, resetRateFallbackLog } = await import("../../src/services/bulk-send.js");
const { classifySesFailure } = await import("../../src/services/ses.js");

/**
 * Virtual time. `sleep` advances the clock instead of waiting on it.
 *
 * 🛑 SAFE ONLY BECAUSE `RateLimiter.take()` IS SERIALISED. Admissions happen one
 * at a time, so each one's sleep advances the clock for itself and the recorded
 * admission times are exactly what a real clock would have shown. Concurrent
 * BACKOFF sleeps are not serialised and collapse to zero real time, which is
 * what makes a five-attempt retry test instant — the assertions there are about
 * how many attempts happened, never about when.
 */
const virtualClock = () => {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms), elapsed: () => t };
};

/**
 * A clock whose every READ moves a second on.
 *
 * 🛑 NEEDED BECAUSE `virtualClock` WOULD DEADLOCK A FROZEN LIMITER, and because
 * a clock that never moves makes `cachedControl` answer "go" from cache for
 * ever — a control test would then pass while never asking the control. Here
 * time always runs forward, so every check is a real one and the limiter always
 * finds a token.
 */
const tickingClock = () => {
  let t = 0;
  return { now: () => (t += 1000), sleep: async (ms: number) => void (t += ms) };
};

const ok = { ok: true as const, messageId: "m-1" };
const fail = (reason: SesFailure, detail?: string) => ({ ok: false as const, reason, ...(detail ? { detail } : {}) });

beforeEach(() => {
  isSesConfigured.mockReturnValue(true);
  sesSendRate.mockResolvedValue(14);
  resetRateFallbackLog();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

// ── The rate the run is allowed ──────────────────────────────────────────────

describe("bulkRatePerSec — 80% of the account, floor 1", () => {
  it("leaves a fifth of the account's rate for transactional mail", async () => {
    // 🛑 THE 20% IS THE POINT, NOT A MARGIN OF ERROR. MaxSendRate belongs to the
    // whole account, so a campaign entitled to all of it makes a member's
    // password-reset email queue behind a newsletter — or be the one AWS
    // throttles.
    expect(await bulkRatePerSec()).toBeCloseTo(11.2, 5);
  });

  it("never drops below 1/sec, however small the account's rate", async () => {
    sesSendRate.mockResolvedValue(1);
    expect(await bulkRatePerSec()).toBe(1);
  });

  it("falls back to 1/sec when the rate cannot be read — never faster", async () => {
    sesSendRate.mockResolvedValue(null);
    expect(await bulkRatePerSec()).toBe(1);
  });

  it("falls back to 1/sec when the lookup throws, rather than aborting the run", async () => {
    // A send of 650 must not die before its first message because a quota
    // lookup threw.
    sesSendRate.mockRejectedValue(new Error("network"));
    expect(await bulkRatePerSec()).toBe(1);
  });

  it("does not call AWS at all while SES is dormant", async () => {
    isSesConfigured.mockReturnValue(false);
    sesSendRate.mockClear();
    expect(await bulkRatePerSec()).toBe(1);
    expect(sesSendRate).not.toHaveBeenCalled();
  });
});

// ── The limiter ──────────────────────────────────────────────────────────────

describe("RateLimiter — N a second, under a burst", () => {
  it("spaces admissions at 1/rate even when every caller asks at once", async () => {
    // The burst: twenty takes started together, nothing awaited in between.
    const clock = virtualClock();
    const limiter = new RateLimiter(10, clock);
    const at: number[] = [];
    await Promise.all(
      Array.from({ length: 20 }, () =>
        limiter.take().then(() => {
          at.push(clock.now());
        }),
      ),
    );

    at.sort((a, b) => a - b);
    // No rolling one-second window holds more than the rate. This is the
    // assertion a leaky bucket with capacity > 1 would fail: it would let ten
    // through instantly and ten more as it refilled, putting twenty into the
    // first second.
    for (const start of at) {
      expect(at.filter((x) => x >= start && x < start + 1000).length).toBeLessThanOrEqual(10);
    }
    // Nineteen gaps of 100 ms.
    expect(at[19]).toBeGreaterThanOrEqual(1900);
  });

  it("counts time spent INSIDE a send towards the next admission", async () => {
    // 🛑 A fixed `sleep(pace)` after each send adds the call's own latency to
    // the gap, so "14/sec" would deliver about six. The limiter measures against
    // the clock: a send that took longer than the gap means the next admission
    // is already due.
    const clock = virtualClock();
    const limiter = new RateLimiter(10, clock);
    await limiter.take();
    await clock.sleep(500); // a slow send, five times the 100ms gap
    const before = clock.now();
    await limiter.take();
    expect(clock.now() - before).toBe(0);
  });

  it("stops everyone when AWS says we are going too fast", async () => {
    const clock = virtualClock();
    const limiter = new RateLimiter(100, clock); // 10ms gaps — the penalty dominates
    await limiter.take();
    limiter.penalise(1000);
    const before = clock.now();
    await limiter.take();
    expect(clock.now() - before).toBeGreaterThanOrEqual(1000);
  });
});

// ── The classifier (the REAL one, from services/ses.ts) ──────────────────────

describe("classifySesFailure — retry this, never retry that", () => {
  it("reads 429 as throttled", () => {
    expect(classifySesFailure(429, "")).toBe("throttled");
  });

  it("reads the error TYPE as throttled even when the status is 400", () => {
    // SESv2 sends TooManyRequestsException; older AWS services send
    // ThrottlingException, sometimes with a colon and a URL after it.
    expect(classifySesFailure(400, "TooManyRequestsException")).toBe("throttled");
    expect(classifySesFailure(400, "ThrottlingException")).toBe("throttled");
    expect(classifySesFailure(400, "Throttling")).toBe("throttled");
  });

  it("reads 5xx as transient", () => {
    expect(classifySesFailure(500, "")).toBe("transient");
    expect(classifySesFailure(503, "ServiceUnavailable")).toBe("transient");
  });

  it("reads an ordinary 4xx as rejected — the same message would be refused again", () => {
    expect(classifySesFailure(400, "MessageRejected")).toBe("rejected");
    expect(classifySesFailure(404, "NotFoundException")).toBe("rejected");
  });
});

// ── The retry path ───────────────────────────────────────────────────────────

describe("bulkSend — what happens to one recipient", () => {
  const harness = () => {
    const sent: string[] = [];
    const failed: { item: string; reason: SesFailure }[] = [];
    return {
      sent,
      failed,
      onSent: async (item: string) => void sent.push(item),
      onFailed: async (item: string, reason: SesFailure) => void failed.push({ item, reason }),
      clock: virtualClock(),
      jitter: () => 1,
    };
  };

  it("retries a throttle and records ONE send when it lands", async () => {
    // 🛑 THE DEFECT THIS MODULE EXISTS FOR: a throttled recipient is retried,
    // not marked `failed` on the first 429 and never heard from again.
    const h = harness();
    const send = vi.fn().mockResolvedValueOnce(fail("throttled")).mockResolvedValueOnce(ok);
    const report = await bulkSend(["a"], { send, onSent: h.onSent, onFailed: h.onFailed, ratePerSec: 100, clock: h.clock, jitter: h.jitter });

    expect(send).toHaveBeenCalledTimes(2);
    expect(report).toMatchObject({ sent: 1, failed: 0, skipped: 0 });
    expect(h.sent).toEqual(["a"]); // one row flipped, not two
    expect(h.failed).toEqual([]);
  });

  it("retries a fault that certainly sent nothing", async () => {
    const h = harness();
    const send = vi.fn().mockResolvedValueOnce(fail("transient", "getaddrinfo ENOTFOUND email.example")).mockResolvedValueOnce(ok);
    const report = await bulkSend(["a"], { send, onSent: h.onSent, onFailed: h.onFailed, ratePerSec: 100, clock: h.clock, jitter: h.jitter });
    expect(send).toHaveBeenCalledTimes(2);
    expect(report.sent).toBe(1);
  });

  it("🛑 never tries again a send SES did not answer for", async () => {
    const send = vi.fn().mockResolvedValue(fail("transient", "socket hang up"));
    const failed: boolean[] = [];
    const report = await bulkSend(["a"], { send, onFailed: async (_item, _reason, _detail, unconfirmed) => void failed.push(unconfirmed), ratePerSec: 100, clock: virtualClock(), jitter: () => 1 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(report.failed).toBe(1);
    expect(failed).toEqual([true]);
  });

  it("does NOT retry a rejection — the same message earns the same refusal", async () => {
    const h = harness();
    const send = vi.fn().mockResolvedValue(fail("rejected", "Email address is not verified"));
    const report = await bulkSend(["a"], { send, onSent: h.onSent, onFailed: h.onFailed, ratePerSec: 100, clock: h.clock, jitter: h.jitter });

    expect(send).toHaveBeenCalledTimes(1);
    expect(report).toMatchObject({ sent: 0, failed: 1 });
    expect(h.failed).toEqual([{ item: "a", reason: "rejected" }]);
  });

  it("gives up after five attempts and records the last reason", async () => {
    const h = harness();
    const send = vi.fn().mockResolvedValue(fail("throttled"));
    const report = await bulkSend(["a"], { send, onSent: h.onSent, onFailed: h.onFailed, ratePerSec: 100, clock: h.clock, jitter: h.jitter });

    expect(send).toHaveBeenCalledTimes(BULK_MAX_ATTEMPTS);
    expect(report.failed).toBe(1);
    expect(h.failed[0]?.reason).toBe("throttled");
  });

  it("leaves a dormant send ALONE — neither sent nor failed", async () => {
    // The row stays `queued`, which is what lets the re-drain finish it once SES
    // is switched on. Recording it `failed` would lose the member silently.
    const h = harness();
    const send = vi.fn().mockResolvedValue(fail("not_configured"));
    const report = await bulkSend(["a", "b"], { send, onSent: h.onSent, onFailed: h.onFailed, ratePerSec: 100, clock: h.clock, jitter: h.jitter });

    expect(send).toHaveBeenCalledTimes(2); // once each, no retries
    expect(report).toMatchObject({ sent: 0, failed: 0, skipped: 2 });
    expect(h.sent).toEqual([]);
    expect(h.failed).toEqual([]);
  });

  it("settles every recipient, and one bad address does not stop the rest", async () => {
    const h = harness();
    const send = vi.fn(async (item: string) => (item === "bad" ? fail("rejected") : ok));
    const report = await bulkSend(["a", "bad", "c"], { send, onSent: h.onSent, onFailed: h.onFailed, ratePerSec: 100, clock: h.clock, jitter: h.jitter });

    expect(report).toMatchObject({ sent: 2, failed: 1, skipped: 0 });
    expect(h.sent.sort()).toEqual(["a", "c"]);
  });

  it("does nothing at all, and asks AWS nothing, for an empty list", async () => {
    sesSendRate.mockClear();
    const send = vi.fn();
    const report = await bulkSend([], { send });
    expect(send).not.toHaveBeenCalled();
    expect(report).toMatchObject({ sent: 0, failed: 0, skipped: 0 });
  });
});

// ── Pause and cancel ─────────────────────────────────────────────────────────

describe("bulkSend — the office's Pause and Cancel", () => {
  /** A control that says "go" for the first `n` asks and then `verdict`. */
  const stopAfter = (n: number, verdict: "pause" | "cancel") => {
    let asked = 0;
    return async () => (asked++ < n ? ("go" as const) : verdict);
  };

  it("pauses: stops dispatching, and says how many were never touched", async () => {
    const send = vi.fn().mockResolvedValue(ok);
    const report = await bulkSend(["a", "b", "c", "d", "e", "f"], {
      send,
      shouldContinue: stopAfter(2, "pause"),
      // One worker and a clock that always moves, so "after two asks" is
      // exactly two dispatches.
      concurrency: 1,
      ratePerSec: 10_000,
      clock: tickingClock(),
    });

    expect(send).toHaveBeenCalledTimes(2);
    expect(report.sent).toBe(2);
    expect(report.stoppedBy).toBe("pause");
    expect(report.remaining).toBe(4);
  });

  it("cancels the same way, and names cancel as the cause", async () => {
    // 🛑 THE CAUSE MATTERS TO THE CALLER, not just the stopping. A pause leaves
    // the rows queued for a resume; a cancel settles them as `cancelled`. One
    // `stopped: true` flag would have made those indistinguishable.
    const send = vi.fn().mockResolvedValue(ok);
    const report = await bulkSend(["a", "b", "c"], {
      send,
      shouldContinue: stopAfter(1, "cancel"),
      concurrency: 1,
      ratePerSec: 10_000,
      clock: tickingClock(),
    });

    expect(report.stoppedBy).toBe("cancel");
    expect(report.sent).toBe(1);
    expect(report.remaining).toBe(2);
  });

  it("lets the messages already in flight finish", async () => {
    // Abandoning a send mid-request would hand a member an email Harbour has no
    // record of sending — the one outcome worse than sending too many.
    let settled = 0;
    const send = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 5));
      settled++;
      return ok;
    });
    const report = await bulkSend(Array.from({ length: 20 }, (_, i) => `r${i}`), {
      send,
      shouldContinue: stopAfter(5, "pause"),
      ratePerSec: 10_000,
      clock: tickingClock(),
    });
    // Every send that STARTED also finished before bulkSend resolved.
    expect(settled).toBe(send.mock.calls.length);
    expect(report.sent).toBe(settled);
  });

  it("never asks before the first dispatch has a chance — a 'pause' at once sends nothing", async () => {
    const send = vi.fn().mockResolvedValue(ok);
    const report = await bulkSend(["a", "b"], {
      send,
      shouldContinue: async () => "pause",
      ratePerSec: 10_000,
      clock: tickingClock(),
    });
    expect(send).not.toHaveBeenCalled();
    expect(report).toMatchObject({ sent: 0, stoppedBy: "pause", remaining: 2 });
  });

  it("caches a 'go' briefly so the check is not a query per message", async () => {
    // At 11/sec across five workers an uncached check would be tens of extra
    // reads a second to answer a question that changes at human speed.
    const ask = vi.fn(async () => "go" as const);
    const send = vi.fn().mockResolvedValue(ok);
    // 1000/sec → the limiter's own sleeps advance virtual time about 1 ms a
    // message, so thirty messages span ~30 ms — well inside the 250 ms window.
    await bulkSend(Array.from({ length: 30 }, (_, i) => `r${i}`), {
      send,
      shouldContinue: ask,
      concurrency: 1,
      ratePerSec: 1000,
      clock: virtualClock(),
    });
    expect(send).toHaveBeenCalledTimes(30);
    expect(ask.mock.calls.length).toBeLessThan(30);
  });

  it("runs to the end when no control is given — event reminders pass none", async () => {
    const send = vi.fn().mockResolvedValue(ok);
    const report = await bulkSend(["a", "b", "c"], { send, ratePerSec: 10_000, clock: virtualClock() });
    expect(report).toMatchObject({ sent: 3, stoppedBy: "done", remaining: 0 });
  });
});

// ── The concurrency bound ────────────────────────────────────────────────────

describe("bulkSend — stopping when SES stops answering", () => {
  it("claims nothing more from a worker that was waiting its turn when the run stopped", async () => {
    // A slow rate: the other workers are queued at the limiter while the third
    // unanswered send comes back.
    const items = Array.from({ length: 20 }, (_, i) => `r${i}`);
    const send = vi.fn(async () => fail("transient", "socket hang up"));
    const report = await bulkSend(items, { send, stopAfterUnanswered: 3, ratePerSec: 1, clock: virtualClock() });

    expect(send).toHaveBeenCalledTimes(3);
    expect(report).toMatchObject({ stoppedBy: "unanswered", failed: 3 });
    expect(report.unreached).toEqual(items.slice(3));
  });
});

describe("bulkSend — a few in flight, never more", () => {
  it(`never runs more than ${BULK_CONCURRENCY} sends at once`, async () => {
    let inFlight = 0;
    let peak = 0;
    const send = vi.fn(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1)); // a real round trip, briefly
      inFlight--;
      return ok;
    });

    // A high rate so the limiter is not what bounds this — otherwise the test
    // would pass for the wrong reason.
    const report = await bulkSend(Array.from({ length: 40 }, (_, i) => `r${i}`), { send, ratePerSec: 10_000, clock: virtualClock() });

    expect(report.sent).toBe(40);
    expect(peak).toBeLessThanOrEqual(BULK_CONCURRENCY);
    expect(peak).toBeGreaterThan(1); // and it really is concurrent
  });

  it("does not spawn more workers than there are recipients", async () => {
    let peak = 0;
    let inFlight = 0;
    const send = vi.fn(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      return ok;
    });
    await bulkSend(["a", "b"], { send, ratePerSec: 10_000, clock: virtualClock() });
    expect(peak).toBeLessThanOrEqual(2);
  });
});

// ── Claims and crashes: a second run must never send anyone a second copy ────

describe("bulkSend — each item claimed before it is sent", () => {
  it("passes over an item another run already holds, and spends no token on it", async () => {
    const send = vi.fn().mockResolvedValue(ok);
    const clock = virtualClock();
    const held = new Set(["b", "d"]);
    const report = await bulkSend(["a", "b", "c", "d", "e"], {
      claim: async (item) => !held.has(item),
      send,
      concurrency: 1,
      ratePerSec: 10,
      clock,
    });

    expect(send.mock.calls.map((c) => c[0])).toEqual(["a", "c", "e"]);
    expect(report).toMatchObject({ sent: 3, alreadyClaimed: 2 });
    // At 10/sec each token is 100 ms: one each for the three sends, and the one
    // the worker takes before finding the list empty, so 300 ms. A token per
    // passed-over item would make it 500.
    expect(clock.elapsed()).toBeLessThanOrEqual(300);
  });

  it("claims each item once, however many attempts its send takes", async () => {
    const claim = vi.fn(async () => true);
    const send = vi.fn().mockResolvedValueOnce(fail("throttled")).mockResolvedValueOnce(fail("throttled")).mockResolvedValueOnce(ok);
    await bulkSend(["a"], { claim, send, ratePerSec: 100, clock: virtualClock(), jitter: () => 1 });
    expect(send).toHaveBeenCalledTimes(3);
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it("never claims what a paused run will not send", async () => {
    const claim = vi.fn(async () => true);
    const send = vi.fn().mockResolvedValue(ok);
    const report = await bulkSend(["a", "b", "c"], { claim, send, shouldContinue: async () => "pause", ratePerSec: 10_000, clock: tickingClock() });
    expect(claim).not.toHaveBeenCalled();
    expect(report.stoppedBy).toBe("pause");
  });

  it("hands a dormant item back through onSkipped, so a claim can be released", async () => {
    const skipped: string[] = [];
    const report = await bulkSend(["a", "b"], {
      claim: async () => true,
      send: async () => fail("not_configured"),
      onSkipped: async (item) => void skipped.push(item),
      ratePerSec: 100,
      clock: virtualClock(),
    });
    expect(report.skipped).toBe(2);
    expect(skipped.sort()).toEqual(["a", "b"]);
  });
});

describe("bulkSend — a callback that throws stops the whole run", () => {
  it("🛑 stops every worker taking another item, then rethrows once they have finished", async () => {
    // A database fault recording one success. pg-boss retries the job at once,
    // so if the other workers went on sending from their copy of the list,
    // everyone after the fault would get two.
    const sent: string[] = [];
    const items = Array.from({ length: 40 }, (_, i) => `r${i}`);
    const run = bulkSend(items, {
      send: async (item) => {
        await new Promise((r) => setTimeout(r, 1));
        sent.push(item);
        return ok;
      },
      onSent: async (item) => {
        if (item === "r2") throw new Error("connection terminated");
      },
      ratePerSec: 10_000,
      clock: virtualClock(),
    });

    await expect(run).rejects.toThrow("connection terminated");
    // Anything still running in the background would land here.
    await new Promise((r) => setTimeout(r, 50));
    // The fault's own item, plus at most the others already in flight.
    expect(sent.length).toBeLessThanOrEqual(BULK_CONCURRENCY * 2);
    expect(sent.length).toBeLessThan(items.length);
  });
});
