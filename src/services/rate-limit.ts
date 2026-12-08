import { eq, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { rateLimits } from "../db/schema/index.js";
import { isCloudflareAddress } from "../lib/cloudflare-ips.js";
import { peerMaySetForwardedFor } from "./trusted-proxy.js";

// Fixed-window rate limiting in Postgres (the go-live gate in docs/backlog.md):
// enough at ~700-member scale, no Redis. Callers pick the key shape —
//   login failures: per IP+email (success clears; honest users behind one NAT
//                   aren't locked out by a stranger's attempts)
//   coarse caps:    per IP (catches email-rotating credential stuffing)
//                   and per account (catches IP-rotating guessing)
//   enquiry relay:  per IP and per target member (spam cannon protection)
// FAIL-OPEN on DB trouble: if the counter can't be read the request proceeds —
// at this scale availability beats strictness, and the failure is loud in logs.

const expired = (windowSeconds: number) => sql`${rateLimits.windowStart} <= now() - (${windowSeconds} * interval '1 second')`;

/** Count a hit against the key. True = allowed, false = over the limit. */
export async function consume(key: string, limit: number, windowSeconds: number): Promise<boolean> {
  try {
    const [row] = await db
      .insert(rateLimits)
      .values({ key, count: 1 })
      .onConflictDoUpdate({
        target: rateLimits.key,
        set: {
          count: sql`CASE WHEN ${expired(windowSeconds)} THEN 1 ELSE ${rateLimits.count} + 1 END`,
          windowStart: sql`CASE WHEN ${expired(windowSeconds)} THEN now() ELSE ${rateLimits.windowStart} END`,
        },
      })
      .returning({ count: rateLimits.count });
    return (row?.count ?? 0) <= limit;
  } catch (err) {
    console.error("rate-limit consume failed (failing open):", err);
    return true;
  }
}

/** Is the key currently over the limit? Read-only — does not count a hit. */
export async function isLimited(key: string, limit: number, windowSeconds: number): Promise<boolean> {
  try {
    const [row] = await db
      .select({ count: rateLimits.count, fresh: sql<boolean>`NOT (${expired(windowSeconds)})` })
      .from(rateLimits)
      .where(eq(rateLimits.key, key))
      .limit(1);
    return Boolean(row && row.fresh && row.count >= limit);
  } catch (err) {
    console.error("rate-limit check failed (failing open):", err);
    return false;
  }
}

/** Give back one hit `consume` counted: an attempt counted before it was
 *  judged, that turned out not to be a failure. */
export async function refund(key: string): Promise<void> {
  try {
    await db.update(rateLimits).set({ count: sql`GREATEST(${rateLimits.count} - 1, 0)` }).where(eq(rateLimits.key, key));
  } catch {
    // best-effort
  }
}

/** The longest window any caller uses is a day (welcome-resend); a row whose
 *  window started two days ago counts for nothing. */
const PRUNE_AFTER_SECONDS = 2 * 24 * 3600;

/** Delete the counters whose window has long expired, for the daily
 *  housekeeping: the per-IP keys (the directory's above all) add a row per
 *  visitor, and a visitor's address is not kept past its use. Returns the
 *  number deleted. Throws, unlike the calls above: a sweep that fails should
 *  fail its job. */
export async function pruneExpiredLimits(): Promise<number> {
  const gone = await db.delete(rateLimits).where(expired(PRUNE_AFTER_SECONDS)).returning({ key: rateLimits.key });
  return gone.length;
}

/** The per-account failed sign-in counter (api/auth/login.ts). Here so a
 *  completed password reset can clear it (services/password-reset.ts). */
export const loginAccountKey = (email: string): string => `login-acct:${email.trim().toLowerCase()}`;

/** Forget a key (e.g. successful login clears that IP+email's failure count). */
export async function clearLimit(key: string): Promise<void> {
  try {
    await db.delete(rateLimits).where(eq(rateLimits.key, key));
  } catch {
    // best-effort
  }
}

/** The socket peer Caddy saw: the last X-Forwarded-For entry, else `fallback`.
 *  🛑 The header is read only when the connection came from the proxy
 *  (services/trusted-proxy.ts): from anywhere else it is the caller's own
 *  writing, and the connection's address (`fallback`) is the answer. */
export function peerAddress(request: Request, fallback?: string): string | undefined {
  if (fallback !== undefined && !peerMaySetForwardedFor(fallback)) return fallback;
  const xff = request.headers.get("x-forwarded-for");
  const hops = xff?.split(",").map((h) => h.trim()).filter(Boolean);
  return hops?.[hops.length - 1] || fallback;
}

/**
 * Client IP behind our single Caddy hop.
 *
 * Caddy APPENDS the real socket peer to X-Forwarded-For, so the header is
 * `<anything the client sent...>, <real client IP>`. Trust only the LAST entry —
 * everything before it is attacker-supplied and would let a spoofed
 * `X-Forwarded-For` rotate the rate-limit key on every request. Fall back to the
 * socket address (Astro `clientAddress`) when there is no proxy hop, e.g. local dev.
 *
 * 🛑 BEHIND CLOUDFLARE that peer is a Cloudflare edge, so when (and only when)
 * the peer is in Cloudflare's published ranges, the visitor is the
 * `CF-Connecting-IP` header Cloudflare sets. From any other peer that header is
 * ignored: anybody can send it.
 */
export function clientIp(request: Request, fallback?: string): string {
  const peer = peerAddress(request, fallback);
  const viaCloudflare = request.headers.get("cf-connecting-ip")?.trim();
  if (peer && viaCloudflare && isCloudflareAddress(peer)) return viaCloudflare;
  return peer || "unknown";
}
