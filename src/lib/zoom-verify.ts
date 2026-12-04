import { createHmac, timingSafeEqual } from "node:crypto";

// Zoom webhook authenticity (docs/zoom-integration.md). Pure crypto, no env/DB, so
// it's unit-testable and the route stays thin — mirrors lib/sns-verify.ts.
//
// Zoom signs each delivery with the app's Secret Token:
//   message   = "v0:{x-zm-request-timestamp}:{raw request body}"
//   signature = "v0=" + HMAC-SHA256(secretToken, message)   (lower-case hex)
//
// Verification MUST use the raw body exactly as received — re-serialising the
// parsed JSON changes the bytes and the signature will never match.

/** Constant-time compare that can't leak length either. */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export const zoomSignature = (secret: string, rawBody: string, timestamp: string): string =>
  `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${rawBody}`).digest("hex")}`;

/**
 * True when this delivery genuinely came from our Zoom app.
 *
 * Fail-closed on every missing input, and reject stale timestamps so a captured
 * request can't be replayed indefinitely (Zoom's own guidance; 5 minutes matches
 * their retry window comfortably).
 */
export function verifyZoomWebhook(opts: { secret: string | undefined; rawBody: string; signature: string | null; timestamp: string | null; now?: number; toleranceSeconds?: number }): boolean {
  const { secret, rawBody, signature, timestamp } = opts;
  if (!secret || !signature || !timestamp) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return false;
  const now = opts.now ?? Date.now();
  const tolerance = (opts.toleranceSeconds ?? 300) * 1000;
  // Zoom documents x-zm-request-timestamp as epoch SECONDS (10 digits). Reading
  // it as milliseconds would reject every genuine delivery as stale, silently,
  // since the caller returns the same 403 as a bad signature.
  // Accept either unit (< 1e12 can only be seconds until the year 33658); the
  // signature itself always uses the raw header string, unchanged.
  const tsMs = ts < 1e12 ? ts * 1000 : ts;
  // Guard both directions — a future-dated request is as suspicious as an old one.
  if (Math.abs(now - tsMs) > tolerance) return false;
  return safeEqual(zoomSignature(secret, rawBody, timestamp), signature);
}

/**
 * The one-time endpoint handshake: Zoom POSTs `endpoint.url_validation` with a
 * plainToken and expects it echoed back alongside its HMAC. Getting this wrong is
 * why an event subscription won't save.
 */
export const zoomUrlValidation = (secret: string, plainToken: string): { plainToken: string; encryptedToken: string } => ({
  plainToken,
  encryptedToken: createHmac("sha256", secret).update(plainToken).digest("hex"),
});
