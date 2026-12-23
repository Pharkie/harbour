import { and, eq, inArray, like, notLike, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { rateLimits } from "../db/schema/index.js";
import { isCloudflareAddress } from "../lib/cloudflare-ips.js";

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

/** Count a hit against the key and say what the count stands at (0 when the
 *  counter could not be written: fail open). */
export async function hit(key: string, windowSeconds: number): Promise<number> {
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
    return row?.count ?? 0;
  } catch (err) {
    console.error("rate-limit consume failed (failing open):", err);
    return 0;
  }
}

/** Count a hit against the key. True = allowed, false = over the limit. */
export async function consume(key: string, limit: number, windowSeconds: number): Promise<boolean> {
  return (await hit(key, windowSeconds)) <= limit;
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

/** The longest window a caller uses is a day (welcome-resend), the yearly keys
 *  below apart; a row whose window started two days ago counts for nothing. */
const PRUNE_AFTER_SECONDS = 2 * 24 * 3600;

/** A key starting with this holds its window for a year
 *  (services/refused-email-notice.ts), so the prune keeps it that long. */
export const YEARLY_KEY = "yearly:";
export const YEAR_SECONDS = 366 * 24 * 3600;

/** Delete the counters whose window has long expired, for the daily
 *  housekeeping: the per-IP keys (the directory's above all) add a row per
 *  visitor, and a visitor's address is not kept past its use. Returns the
 *  number deleted. Throws, unlike the calls above: a sweep that fails should
 *  fail its job. */
export async function pruneExpiredLimits(): Promise<number> {
  const done = or(and(expired(PRUNE_AFTER_SECONDS), notLike(rateLimits.key, `${YEARLY_KEY}%`)), expired(YEAR_SECONDS));
  const gone = await db.delete(rateLimits).where(done).returning({ key: rateLimits.key });
  return gone.length;
}

/** The per-account failed sign-in counter (api/auth/login.ts). Here so a
 *  completed password reset can clear it (services/password-reset.ts). */
export const loginAccountKey = (email: string): string => `login-acct:${email.trim().toLowerCase()}`;

/** Every counter the per-account sign-in limit keeps (the hour's, the day's and
 *  the slow lanes' rows): a sign-in or a completed reset forgets them all, so a
 *  member is never held by anybody else's guesses. */
export async function clearAccountLimits(email: string): Promise<void> {
  const base = loginAccountKey(email);
  try {
    await db.delete(rateLimits).where(inArray(rateLimits.key, [base, `${base}:day`, `${base}:slow`, `${base}:slow-day`, `${base}:degraded`]));
  } catch {
    // best-effort
  }
}

/** Seconds left in a key's window; 0 when it has none or has expired. Read-only. */
export async function windowLeft(key: string, windowSeconds: number): Promise<number> {
  try {
    const [row] = await db
      .select({ left: sql<number>`CEIL(EXTRACT(EPOCH FROM (${rateLimits.windowStart} + (${windowSeconds} * interval '1 second') - now())))::int` })
      .from(rateLimits)
      .where(eq(rateLimits.key, key))
      .limit(1);
    return Math.max(0, row?.left ?? 0);
  } catch (err) {
    console.error("rate-limit window read failed (failing open):", err);
    return 0;
  }
}

/** Start (or restart) a block that lasts `windowSeconds` from now. Read it back
 *  with `windowLeft`. Used where "blocked for an hour" must mean an hour from the
 *  moment the limit was reached, not from the first failure in a fixed window. */
export async function startBlock(key: string): Promise<void> {
  try {
    await db
      .insert(rateLimits)
      .values({ key, count: 1 })
      .onConflictDoUpdate({ target: rateLimits.key, set: { count: 1, windowStart: sql`now()` } });
  } catch (err) {
    console.error("rate-limit block failed (failing open):", err);
  }
}

/** Keep a block running `windowSeconds` from now, in ONE statement; true when it
 *  was not running before (new, or expired). Two requests racing to start it
 *  cannot both be told "first". */
export async function refreshBlock(key: string, windowSeconds: number): Promise<boolean> {
  try {
    const [row] = await db
      .insert(rateLimits)
      .values({ key, count: 1 })
      .onConflictDoUpdate({
        target: rateLimits.key,
        set: { count: sql`CASE WHEN ${expired(windowSeconds)} THEN 1 ELSE ${rateLimits.count} + 1 END`, windowStart: sql`now()` },
      })
      .returning({ count: rateLimits.count });
    return row?.count === 1;
  } catch (err) {
    console.error("rate-limit block failed (failing open):", err);
    return false;
  }
}

/** An address's eight hextets (IPv6), or its four octets as an IPv4 string. */
function parseAddress(ip: string): { v4: string } | { groups: string[] } | null {
  const v4 = (a: string): string | null => {
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
    return m && [m[1], m[2], m[3], m[4]].every((o) => Number(o) <= 255) ? [m[1], m[2], m[3], m[4]].map(Number).join(".") : null;
  };
  const plain = ip.trim().toLowerCase().replace(/%.*$/, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(plain);
  if (mapped) {
    const a = v4(mapped[1]!);
    return a ? { v4: a } : null;
  }
  if (!plain.includes(":")) {
    const a = v4(plain);
    return a ? { v4: a } : null;
  }
  const [head, tail, ...rest] = plain.split("::");
  if (rest.length > 0 || !/^[0-9a-f:]*$/.test(plain)) return null;
  const first = head ? head.split(":") : [];
  const last = tail ? tail.split(":") : [];
  if (tail === undefined && first.length !== 8) return null;
  const groups = tail === undefined ? first : [...first, ...Array<string>(Math.max(0, 8 - first.length - last.length)).fill("0"), ...last];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return { groups: groups.map((g) => g.replace(/^0+(?=.)/, "")) };
}

/**
 * The network an address belongs to: its /24 (IPv4) or /48 (IPv6), as a key
 * part. Null for anything that is not an address ("unknown"). An IPv4-mapped
 * IPv6 address (`::ffff:a.b.c.d`) is the IPv4 address it wraps.
 */
export function networkOf(ip: string): string | null {
  const a = parseAddress(ip);
  if (!a) return null;
  return "v4" in a ? `${a.v4.split(".").slice(0, 3).join(".")}.0/24` : `${a.groups.slice(0, 3).join(":")}::/48`;
}

/** The network the whole-site attack count tells apart: the /24, or for IPv6 the
 *  /32 (an attacker rotating through a /48 or a /64 is still one source). */
export function siteNetworkOf(ip: string): string | null {
  const a = parseAddress(ip);
  if (!a) return null;
  return "v4" in a ? `${a.v4.split(".").slice(0, 3).join(".")}.0/24` : `${a.groups.slice(0, 2).join(":")}::/32`;
}

/** How many keys under a prefix have a window still running (each started at its
 *  key's first hit): a sliding count of distinct things seen in the last window. */
export async function liveKeys(prefix: string, windowSeconds: number): Promise<number> {
  try {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(rateLimits)
      .where(and(like(rateLimits.key, `${prefix}%`), sql`${rateLimits.windowStart} > now() - (${windowSeconds} * interval '1 second')`));
    return row?.n ?? 0;
  } catch (err) {
    console.error("rate-limit live count failed (failing open):", err);
    return 0;
  }
}

/** What counts as ONE address for a per-address limit: the IPv4 address, or the
 *  IPv6 /64 (one subscriber is handed a whole /64, so keying the full address
 *  would let a single machine rotate through 2^64 of them). Anything that is not
 *  an address stands for itself. */
export function addressOf(ip: string): string {
  const a = parseAddress(ip);
  if (!a) return ip;
  return "v4" in a ? a.v4 : `${a.groups.slice(0, 4).join(":")}::/64`;
}

/** Forget a key (e.g. successful login clears that IP+email's failure count). */
export async function clearLimit(key: string): Promise<void> {
  try {
    await db.delete(rateLimits).where(eq(rateLimits.key, key));
  } catch {
    // best-effort
  }
}

/** The socket peer Caddy saw: the last X-Forwarded-For entry, else `fallback`. */
export function peerAddress(request: Request, fallback?: string): string | undefined {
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
