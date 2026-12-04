import { describe, expect, it } from "vitest";

import { verifyZoomWebhook, zoomSignature, zoomUrlValidation } from "../../src/lib/zoom-verify.js";

// The webhook endpoint mutates state (live counts, attendance → CPD certificates),
// so its only gate is this signature check. Every failure path is pinned: a
// regression here would let anyone forge attendance.

const SECRET = "test-secret-token";
const BODY = JSON.stringify({ event: "meeting.participant_joined", payload: { object: { id: 123 } } });
const NOW = 1_800_000_000_000;
const TS = String(NOW);

describe("zoom webhook verification", () => {
  it("accepts a correctly signed, current request", () => {
    const signature = zoomSignature(SECRET, BODY, TS);
    expect(verifyZoomWebhook({ secret: SECRET, rawBody: BODY, signature, timestamp: TS, now: NOW })).toBe(true);
  });

  it("rejects a tampered body", () => {
    const signature = zoomSignature(SECRET, BODY, TS);
    const tampered = BODY.replace("123", "456");
    expect(verifyZoomWebhook({ secret: SECRET, rawBody: tampered, signature, timestamp: TS, now: NOW })).toBe(false);
  });

  it("rejects a signature made with the wrong secret", () => {
    const signature = zoomSignature("someone-elses-secret", BODY, TS);
    expect(verifyZoomWebhook({ secret: SECRET, rawBody: BODY, signature, timestamp: TS, now: NOW })).toBe(false);
  });

  it("rejects a replayed (stale) request, and a future-dated one", () => {
    const signature = zoomSignature(SECRET, BODY, TS);
    // 10 minutes old — outside the 5-minute tolerance.
    expect(verifyZoomWebhook({ secret: SECRET, rawBody: BODY, signature, timestamp: TS, now: NOW + 600_000 })).toBe(false);
    expect(verifyZoomWebhook({ secret: SECRET, rawBody: BODY, signature, timestamp: TS, now: NOW - 600_000 })).toBe(false);
  });

  it("fails closed when anything is missing", () => {
    const signature = zoomSignature(SECRET, BODY, TS);
    // No secret configured (dormant) must never accept a request.
    expect(verifyZoomWebhook({ secret: undefined, rawBody: BODY, signature, timestamp: TS, now: NOW })).toBe(false);
    expect(verifyZoomWebhook({ secret: SECRET, rawBody: BODY, signature: null, timestamp: TS, now: NOW })).toBe(false);
    expect(verifyZoomWebhook({ secret: SECRET, rawBody: BODY, signature, timestamp: null, now: NOW })).toBe(false);
    expect(verifyZoomWebhook({ secret: SECRET, rawBody: BODY, signature, timestamp: "not-a-number", now: NOW })).toBe(false);
  });

  it("answers the url-validation handshake with the token and its HMAC", () => {
    const res = zoomUrlValidation(SECRET, "abc123");
    expect(res.plainToken).toBe("abc123");
    expect(res.encryptedToken).toMatch(/^[0-9a-f]{64}$/);
    // Deterministic — Zoom recomputes it their side and compares.
    expect(zoomUrlValidation(SECRET, "abc123").encryptedToken).toBe(res.encryptedToken);
    expect(zoomUrlValidation("other", "abc123").encryptedToken).not.toBe(res.encryptedToken);
  });
});

describe("timestamp units", () => {
  // Zoom's x-zm-request-timestamp is epoch SECONDS, a 10-digit value. A verifier
  // and tests that both assume milliseconds agree with each other, prove nothing
  // about the real unit, and reject every genuine delivery as stale.
  const SECRET = "s3cret";
  const BODY = '{"event":"meeting.ended"}';

  it("accepts a genuine 10-digit SECONDS timestamp", async () => {
    const { verifyZoomWebhook, zoomSignature } = await import("../../src/lib/zoom-verify.js");
    const nowMs = 1_753_500_000_000;
    const tsSeconds = String(Math.floor(nowMs / 1000) - 30); // 30s ago, in seconds
    const sig = zoomSignature(SECRET, BODY, tsSeconds);
    expect(verifyZoomWebhook({ secret: SECRET, rawBody: BODY, signature: sig, timestamp: tsSeconds, now: nowMs })).toBe(true);
  });

  it("still accepts milliseconds, and still rejects stale in either unit", async () => {
    const { verifyZoomWebhook, zoomSignature } = await import("../../src/lib/zoom-verify.js");
    const nowMs = 1_753_500_000_000;
    const tsMs = String(nowMs - 30_000);
    expect(verifyZoomWebhook({ secret: SECRET, rawBody: BODY, signature: zoomSignature(SECRET, BODY, tsMs), timestamp: tsMs, now: nowMs })).toBe(true);
    const staleSeconds = String(Math.floor(nowMs / 1000) - 600); // 10 min ago
    expect(
      verifyZoomWebhook({ secret: SECRET, rawBody: BODY, signature: zoomSignature(SECRET, BODY, staleSeconds), timestamp: staleSeconds, now: nowMs }),
    ).toBe(false);
  });
});
