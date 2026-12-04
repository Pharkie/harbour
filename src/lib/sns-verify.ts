import { createVerify } from "node:crypto";

// Verify an Amazon SNS message signature so the SES→SNS webhook can trust it
// cryptographically (a shared secret in the URL is fail-open and leaks into
// proxy logs). Implements the documented SNS scheme:
//   1. SigningCertURL must be an https amazonaws.com SNS host (anti-SSRF/forgery);
//   2. rebuild the canonical string-to-sign from the message fields in the
//      AWS-specified order for the message Type;
//   3. RSA-verify the base64 Signature with the cert's public key
//      (SHA1 for SignatureVersion 1, SHA256 for 2).
// https://docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html

export type SnsMessage = Record<string, unknown>;

// Fields, in order, that go into the signature for each message type. Subject is
// included only when present (Notifications only).
const SIGNABLE: Record<string, string[]> = {
  Notification: ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"],
  SubscriptionConfirmation: ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"],
  UnsubscribeConfirmation: ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"],
};

/**
 * Certs we have already used to verify a real message.
 *
 * 🛑 BOUNDED, KEYED ON THE CERT'S IDENTITY, AND FILLED ONLY AFTER A SIGNATURE
 * VERIFIES. Keyed on the raw `SigningCertURL` and written on fetch, an
 * unauthenticated POST to /api/email/events with a cert URL differing only by
 * its query string would add an entry every time, for ever.
 *
 * Eight is generous: SNS rotates its signing certificate, so at any moment there
 * are one or two in play across the regions we subscribe from (one).
 */
const CERT_CACHE_MAX = 8;
const certCache = new Map<string, string>();

/** Remember a cert, oldest out first. Map iterates in insertion order, so the
 *  first key is the least recently ADDED; re-inserting on a hit is what makes it
 *  least recently USED. */
function rememberCert(key: string, pem: string): void {
  certCache.delete(key);
  certCache.set(key, pem);
  while (certCache.size > CERT_CACHE_MAX) {
    const oldest = certCache.keys().next();
    if (oldest.done) break;
    certCache.delete(oldest.value);
  }
}

/**
 * Only an https SNS endpoint on amazonaws.com, serving a single `.pem` file, may
 * serve the signing cert.
 *
 * The scheme and the host pattern are what AWS's own validators check — the
 * published `sns-validator` tests `protocol === 'https:'`, a `.pem` suffix and
 * `/^sns\.[a-zA-Z0-9\-]{3,}\.amazonaws\.com(\.cn)?$/`, and the AWS guidance is
 * "reject any URLs outside AWS domains". We are narrower on two counts and both
 * are deliberate: no `.cn` (the Society's topic is eu-west-2, and a region we do not
 * subscribe from is not a region we should fetch from), and the path must be ONE
 * segment ending `.pem` rather than merely ending in one. A suffix test admits
 * `/a/b/c/../../x.pem` and any amount of padding, which is a request we would
 * make on an unauthenticated caller's say-so.
 */
export function isValidSigningCertUrl(u: string): boolean {
  try {
    const url = new URL(u);
    return url.protocol === "https:" && /^sns\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname) && /^\/[A-Za-z0-9_.-]+\.pem$/.test(url.pathname);
  } catch {
    return false;
  }
}

/** What identifies the certificate, as opposed to how a caller spelled the URL.
 *  A query string names no different file, and must not name a different cache
 *  entry either. */
function certKey(u: string): string {
  const url = new URL(u);
  return `${url.origin}${url.pathname}`;
}

/** The canonical string-to-sign for this message (null for an unknown type). */
export function canonicalString(msg: SnsMessage): string | null {
  const keys = SIGNABLE[String(msg.Type)];
  if (!keys) return null;
  let s = "";
  for (const k of keys) {
    const v = msg[k];
    if (v === undefined || v === null) continue; // Subject is optional
    s += `${k}\n${String(v)}\n`;
  }
  return s;
}

/** The cert, from memory or from AWS. Nothing is remembered here — see
 *  `rememberCert`, which the caller reaches only after the signature verifies. */
async function fetchCert(key: string, url: string): Promise<string | null> {
  const cached = certCache.get(key);
  if (cached) {
    // Re-insert so a cert in daily use is not the one evicted.
    rememberCert(key, cached);
    return cached;
  }
  // Bounded: this runs inside SES's webhook request, and a cert host that never
  // answers would hold it open. A timeout is an unverifiable message, refused.
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) }).catch(() => null);
  if (!res || !res.ok) return null;
  return res.text().catch(() => null);
}

/** True only if the message carries a valid SNS signature from an AWS cert. */
export async function verifySnsMessage(msg: SnsMessage): Promise<boolean> {
  const certUrl = String(msg.SigningCertURL ?? "");
  const signature = String(msg.Signature ?? "");
  if (!signature || !isValidSigningCertUrl(certUrl)) return false;
  const str = canonicalString(msg);
  if (str === null) return false;
  const key = certKey(certUrl);
  const cert = await fetchCert(key, certUrl);
  if (!cert) return false;
  const algo = String(msg.SignatureVersion) === "2" ? "RSA-SHA256" : "RSA-SHA1";
  let verified: boolean;
  try {
    const verifier = createVerify(algo);
    verifier.update(str, "utf8");
    verified = verifier.verify(cert, signature, "base64");
  } catch {
    return false;
  }
  // 🛑 CACHED ONLY NOW. Storing on a successful FETCH let an unauthenticated
  // caller decide what this process holds in memory; storing on a successful
  // VERIFY means every entry was proved to be an AWS signing certificate by a
  // message AWS signed.
  if (verified) rememberCert(key, cert);
  return verified;
}
