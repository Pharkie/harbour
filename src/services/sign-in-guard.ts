import { deviceAccountKey, deviceCookieGood, deviceKey } from "./device-cookie.js";
import { addressOf, clearAccountLimits, clearLimit, consume, hit, liveKeys, loginAccountKey, networkOf, refreshBlock, refund, siteNetworkOf, startBlock, windowLeft } from "./rate-limit.js";
import { MONITOR_LOGIN_EMAIL, monitorLoginState } from "./monitor-login.js";
import { turnstileConfigured, verifyTurnstile, type TurnstileResult } from "./turnstile.js";

// The limits on the password step (api/auth/login.ts), in one place so the route
// stays readable and each limit has a test. Every pause is a wait, never a lock:
// the member gets in on a later try, and a sign-in or a completed password reset
// forgets the account's counts.
//
//   per address + account   5 tries / 15 min, then the rest of the 15 min
//   per address             20 tries / hour, then blocked an hour (IPv6: a /64)
//   per network (/24, /48)  50 tries / hour, then blocked an hour
//   per account, any address (skipped by a good device cookie)
//     10 tries / hour       then one try a minute
//     30 tries / day        then one try every 15 minutes
//   Turnstile               every sign-in, reset request and welcome-link request
//                           passes a Cloudflare check whenever both keys are set
//                           (if Cloudflare cannot be reached, the account's
//                           one-a-minute lane applies instead)
//   whole site, DETECTION   more than 30 failures in 15 minutes from at least 5
//                           networks: one email to the superadmins per episode
//                           and a log line. It changes nothing for anybody.
//
// 🛑 EVERY TRY IS COUNTED BEFORE THE PASSWORD IS JUDGED, atomically, and a
// correct password gives its counts back. Reading first and writing after the
// hash let a burst of parallel posts all pass; counting first (as the code
// step does, api/auth/login-2fa.ts) cannot be raced.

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
  device: { limit: 10, window: HOUR },
  deviceAccount: { limit: 30, window: HOUR },
  site: { limit: 30, window: QUARTER, networks: 5 },
  attackFor: HOUR,
} as const;

const pairKey = (addr: string, email: string): string => `login:${addr}:${email.trim().toLowerCase()}`;
const ipKey = (addr: string): string => `login-ip:${addr}`;
const networkKey = (net: string): string => `login-net:${net}`;
const SITE_KEY = "login-site";
const SITE_NET_PREFIX = "login-site-net:";
const ATTACK_KEY = "login-attack";

/** Has the detection (`recordSiteFailure`) flagged an episode in the last hour?
 *  Read by tests and the one-email rule only: nothing a member sees depends on it. */
export async function episodeOngoing(): Promise<boolean> {
  return (await windowLeft(ATTACK_KEY, LIMITS.attackFor)) > 0;
}

/** Does a sign-in (and a reset or welcome-link request) need a Turnstile token?
 *  Always, whenever both keys are set. */
export async function turnstileRequired(): Promise<boolean> {
  return turnstileConfigured();
}

/** The Turnstile check for a form: "not-needed" when no keys are set; otherwise
 *  Cloudflare's verdict. The uptime monitor's own account (services/monitor-login.ts:
 *  no membership, no role, a long random password) is let through unchecked, or
 *  the monitor could never sign in; its account lanes still apply. */
export async function turnstileCheck(form: FormData, ip: string, action: string, email?: string): Promise<TurnstileResult | "not-needed"> {
  if (!(await turnstileRequired())) return "not-needed";
  // The typed address is compared to the monitor's own FIRST: only that one
  // address ever costs a record lookup, so no other address can be told apart by
  // timing.
  if (email && email.trim().toLowerCase() === MONITOR_LOGIN_EMAIL) {
    const state = await monitorLoginState(email);
    if (state.kind === "monitor" && !state.archived) return "not-needed";
  }
  return verifyTurnstile(form.get("cf-turnstile-response"), ip, action);
}

/** Seconds this address (or its network) is blocked for; 0 when it is not.
 *  Asked BEFORE Cloudflare is, so a blocked address costs no siteverify call. */
export async function blockedFor(ip: string): Promise<number> {
  const addr = addressOf(ip);
  const net = networkOf(ip);
  return Math.max(await windowLeft(`block:${ipKey(addr)}`, HOUR), net ? await windowLeft(`block:${networkKey(net)}`, HOUR) : 0);
}

export type Attempt = {
  /** Seconds this attempt must wait; 0 when it may go ahead. */
  wait: number;
  /** Say how the try ended. A correct password gives its counts back; a wrong
   *  one feeds the whole-site count. Call once, only when `wait` is 0. */
  settle: (correct: boolean) => Promise<void>;
};

/**
 * Count this try against every limit and say whether it may go ahead.
 * `device` is the device cookie the browser sent; `degraded` is true when
 * Turnstile could not be reached (the account's one-a-minute
 * lane applies instead of the check).
 */
export async function beginAttempt(ip: string, email: string, opts: { device?: string | null; degraded?: boolean } = {}): Promise<Attempt> {
  const addr = addressOf(ip);
  const net = networkOf(ip);
  const taken: string[] = [];
  const take = async (key: string, limit: number, window: number): Promise<boolean> => {
    const ok = await consume(key, limit, window);
    if (ok) taken.push(key);
    return ok;
  };
  const refuse = async (wait: number): Promise<Attempt> => {
    await Promise.all(taken.map((k) => refund(k)));
    return { wait: Math.max(wait, 1), settle: async () => {} };
  };

  const blocked = await blockedFor(ip);
  if (blocked > 0) return refuse(blocked);

  const pair = pairKey(addr, email);
  let wait = 0;
  if (!(await take(pair, LIMITS.pair.limit, LIMITS.pair.window))) wait = Math.max(wait, await windowLeft(pair, LIMITS.pair.window));
  if (!(await take(ipKey(addr), LIMITS.ip.limit, LIMITS.ip.window))) {
    await startBlock(`block:${ipKey(addr)}`);
    wait = HOUR;
  }
  if (net && !(await take(networkKey(net), LIMITS.network.limit, LIMITS.network.window))) {
    await startBlock(`block:${networkKey(net)}`);
    wait = HOUR;
  }
  if (wait > 0) return refuse(wait);

  // The account-wide lanes. A good device cookie (its own failures capped)
  // skips them: a stranger's guesses cannot keep the owner out of their browser.
  const acct = loginAccountKey(email);
  const device = opts.device && (await deviceCookieGood(opts.device, email)) ? deviceKey(opts.device) : null;
  const deviceOk = device ? await takeDevice(take, device, email) : false;
  if (!deviceOk) {
    const hourOk = await take(acct, LIMITS.accountHour.limit, LIMITS.accountHour.window);
    const dayOk = await take(`${acct}:day`, LIMITS.accountDay.limit, LIMITS.accountDay.window);
    // No answer from Cloudflare: the account takes one try a minute instead of
    // the check (an outage fallback, not a mode).
    const lane = !dayOk ? { key: `${acct}:slow-day`, window: QUARTER } : !hourOk ? { key: `${acct}:slow`, window: MINUTE } : opts.degraded === true ? { key: `${acct}:degraded`, window: MINUTE } : null;
    if (lane && !(await consume(lane.key, 1, lane.window))) return refuse(await windowLeft(lane.key, lane.window));
  }

  return {
    wait: 0,
    settle: async (correct) => {
      if (correct) {
        await clearLimit(pair);
        await clearAccountLimits(email);
        await Promise.all([ipKey(addr), ...(net ? [networkKey(net)] : []), ...(device ? [device, deviceAccountKey(email)] : [])].map((k) => refund(k)));
      } else {
        await recordSiteFailure(ip);
      }
    },
  };
}

/** A try on the device path: counted against the cookie's own cap AND the
 *  account's cap across all cookies. Either full and the cookie is ignored. */
async function takeDevice(take: (key: string, limit: number, window: number) => Promise<boolean>, device: string, email: string): Promise<boolean> {
  const own = await take(device, LIMITS.device.limit, LIMITS.device.window);
  const all = await take(deviceAccountKey(email), LIMITS.deviceAccount.limit, LIMITS.deviceAccount.window);
  return own && all;
}

/** A wrong password: feed the whole-site count, and flag an episode when it
 *  has passed its threshold from at least five different networks (two
 *  addresses, or a morning of honest typos, are no attack). Detection only. */
async function recordSiteFailure(ip: string): Promise<void> {
  const failures = await hit(SITE_KEY, LIMITS.site.window);
  // Distinct networks: each one's own key opens its window at its first failure,
  // so the keys still running are the networks that failed in the last 15 minutes
  // (a sliding count; two failures from one network count once).
  await hit(`${SITE_NET_PREFIX}${siteNetworkOf(ip) ?? "unknown"}`, LIMITS.site.window);
  if (failures <= LIMITS.site.limit || (await liveKeys(SITE_NET_PREFIX, LIMITS.site.window)) < LIMITS.site.networks) return;
  // One statement: only the request that starts an episode announces it.
  if (await refreshBlock(ATTACK_KEY, LIMITS.attackFor)) await announceAttack();
}

/** How a try from a signed-in session ended: the right password, a wrong
 *  current password (counts), or something else that never tested it (a weak or
 *  breached new password: gives the try back). */
export type AccountOutcome = "ok" | "wrong" | "other";

/** A try at an account from a signed-in session (a current-password guess when
 *  changing a password): the account-wide lanes, skipped by the same good device
 *  cookie as at the sign-in form. */
export async function accountAttempt(email: string, deviceCookie?: string | null): Promise<{ wait: number; settle: (outcome: AccountOutcome) => Promise<void> }> {
  const taken: string[] = [];
  const take = async (key: string, limit: number, window: number): Promise<boolean> => {
    const ok = await consume(key, limit, window);
    if (ok) taken.push(key);
    return ok;
  };
  const acct = loginAccountKey(email);
  const device = deviceCookie && (await deviceCookieGood(deviceCookie, email)) ? deviceKey(deviceCookie) : null;
  const deviceOk = device ? await takeDevice(take, device, email) : false;
  if (!deviceOk) {
    const hourOk = await take(acct, LIMITS.accountHour.limit, LIMITS.accountHour.window);
    const dayOk = await take(`${acct}:day`, LIMITS.accountDay.limit, LIMITS.accountDay.window);
    const lane = !dayOk ? { key: `${acct}:slow-day`, window: QUARTER } : !hourOk ? { key: `${acct}:slow`, window: MINUTE } : null;
    if (lane && !(await take(lane.key, 1, lane.window))) {
      const wait = Math.max(await windowLeft(lane.key, lane.window), 1);
      await Promise.all(taken.map((k) => refund(k)));
      return { wait, settle: async () => {} };
    }
  }
  return {
    wait: 0,
    settle: async (outcome) => {
      if (outcome === "ok") await clearAccountLimits(email);
      else if (outcome === "other") await Promise.all(taken.map((k) => refund(k)));
    },
  };
}

async function announceAttack(): Promise<void> {
  console.error(`[sign-in-guard] sign-in attack detected: over ${LIMITS.site.limit} failed sign-ins in 15 minutes from ${LIMITS.site.networks} or more networks`);
  try {
    const { sendStaffNotice } = await import("./staff-change-notice.js");
    await sendStaffNotice({ headline: "Sign-in is under attack", what: `More than ${LIMITS.site.limit} failed sign-ins across the site in 15 minutes, from ${LIMITS.site.networks} or more networks. Nothing has been changed for members: the per-account, per-address and per-network limits${turnstileConfigured() ? " and the Cloudflare check" : ""} are already working. The failures are in the logs.`, at: new Date() });
  } catch (err) {
    console.error("[sign-in-guard] alert not sent:", err instanceof Error ? err.message : err);
  }
}
