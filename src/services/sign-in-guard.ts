import { clearAccountLimits, clearLimit, consume, isLimited, loginAccountKey, networkOf, startBlock, windowLeft } from "./rate-limit.js";
import { turnstileConfigured } from "./turnstile.js";

// The limits on the password step (api/auth/login.ts), in one place so the route
// stays readable and each limit has a test. Only FAILED attempts count. Every
// pause is a wait, never a lock: the member gets in on a later try, and a
// sign-in or a completed password reset forgets the account's counts.
//
//   per address + account   5 failures / 15 min, then 15 min
//   per address             20 failures / hour, then blocked an hour
//   per network (/24, /48)  50 failures / hour, then blocked an hour
//   per account, any address
//     10 failures / hour    then one try a minute
//     30 failures / day     then one try every 15 minutes
//   whole site              more than 30 failures / 15 min is "attack mode":
//     for an hour after the last one, everyone must pass Turnstile (when its
//     keys are set) or else every account takes one try every 15 minutes; and
//     the superadmins are emailed once.

const MINUTE = 60;
const QUARTER = 15 * MINUTE;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const LIMITS = {
  pair: { limit: 5, window: QUARTER },
  ip: { limit: 20, window: HOUR },
  network: { limit: 50, window: HOUR },
  accountHour: { limit: 10, window: HOUR },
  accountDay: { limit: 30, window: DAY },
  site: { limit: 30, window: QUARTER },
  attackFor: HOUR,
} as const;

const pairKey = (ip: string, email: string): string => `login:${ip}:${email.trim().toLowerCase()}`;
const ipKey = (ip: string): string => `login-ip:${ip}`;
const networkKey = (net: string): string => `login-net:${net}`;
const SITE_KEY = "login-site";
const ATTACK_KEY = "login-attack";

/** Is the whole site's sign-in in attack mode right now? */
export async function attackMode(): Promise<boolean> {
  return (await windowLeft(ATTACK_KEY, LIMITS.attackFor)) > 0;
}

/** Does a sign-in (and a reset request) need a Turnstile token now? */
export async function turnstileRequired(): Promise<boolean> {
  return turnstileConfigured() && (await attackMode());
}

/**
 * Seconds this attempt must wait, or 0 when it may go ahead. An attempt that is
 * let through a slow lane has used the lane's one try.
 */
export async function signInPause(ip: string, email: string): Promise<number> {
  const net = networkOf(ip);
  const blocks = await Promise.all([
    windowLeft(`block:${ipKey(ip)}`, HOUR),
    net ? windowLeft(`block:${networkKey(net)}`, HOUR) : 0,
    (await isLimited(pairKey(ip, email), LIMITS.pair.limit, LIMITS.pair.window)) ? windowLeft(pairKey(ip, email), LIMITS.pair.window) : 0,
  ]);
  const blocked = Math.max(...blocks);
  if (blocked > 0) return blocked;

  const acct = loginAccountKey(email);
  const dayHeld = await isLimited(`${acct}:day`, LIMITS.accountDay.limit, LIMITS.accountDay.window);
  const hourHeld = await isLimited(acct, LIMITS.accountHour.limit, LIMITS.accountHour.window);
  // With no Turnstile keys, attack mode is the 15-minute lane for every account.
  const attackLane = !turnstileConfigured() && (await attackMode());
  const lane = dayHeld || attackLane ? { key: dayHeld ? `${acct}:slow-day` : `${acct}:attack`, window: QUARTER } : hourHeld ? { key: `${acct}:slow`, window: MINUTE } : null;
  if (!lane) return 0;
  if (await consume(lane.key, 1, lane.window)) return 0;
  return Math.max(await windowLeft(lane.key, lane.window), 1);
}

/** Count a wrong password against every limit, and trip attack mode when the
 *  whole site has passed its threshold. */
export async function recordFailure(ip: string, email: string): Promise<void> {
  const acct = loginAccountKey(email);
  const net = networkOf(ip);
  await Promise.all([
    consume(pairKey(ip, email), LIMITS.pair.limit, LIMITS.pair.window),
    consume(acct, LIMITS.accountHour.limit, LIMITS.accountHour.window),
    consume(`${acct}:day`, LIMITS.accountDay.limit, LIMITS.accountDay.window),
  ]);
  // A reached limit starts a block that runs an hour from NOW, not from the
  // window's first failure.
  await consume(ipKey(ip), LIMITS.ip.limit, LIMITS.ip.window);
  if (await isLimited(ipKey(ip), LIMITS.ip.limit, LIMITS.ip.window)) await startBlock(`block:${ipKey(ip)}`);
  if (net) {
    await consume(networkKey(net), LIMITS.network.limit, LIMITS.network.window);
    if (await isLimited(networkKey(net), LIMITS.network.limit, LIMITS.network.window)) await startBlock(`block:${networkKey(net)}`);
  }
  if (!(await consume(SITE_KEY, LIMITS.site.limit, LIMITS.site.window))) {
    const already = await attackMode();
    await startBlock(ATTACK_KEY);
    if (!already) await announceAttack();
  }
}

/** A correct password: forget this pair and this account's counts. */
export async function recordSuccess(ip: string, email: string): Promise<void> {
  await clearLimit(pairKey(ip, email));
  await clearAccountLimits(email);
}

async function announceAttack(): Promise<void> {
  const effect = turnstileConfigured()
    ? "Every sign-in and password reset request now has to pass a Cloudflare check, until an hour after the failures stop."
    : "Cloudflare Turnstile is not set up, so every account now takes one sign-in try every 15 minutes, until an hour after the failures stop.";
  console.error(`[sign-in-guard] attack mode on: over ${LIMITS.site.limit} failed sign-ins in 15 minutes`);
  try {
    const { sendStaffNotice } = await import("./staff-change-notice.js");
    await sendStaffNotice({ headline: "Sign-in is under attack", what: `More than ${LIMITS.site.limit} failed sign-ins across the site in 15 minutes. ${effect}`, at: new Date() });
  } catch (err) {
    console.error("[sign-in-guard] alert not sent:", err instanceof Error ? err.message : err);
  }
}
