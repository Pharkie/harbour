import { deviceCookieValid, deviceKey } from "./device-cookie.js";
import { addressOf, clearAccountLimits, clearLimit, consume, hit, isLimited, loginAccountKey, networkOf, refreshBlock, refund, startBlock, windowLeft } from "./rate-limit.js";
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
//   whole site              more than 30 failures in 15 minutes from at least 5
//     networks is "attack mode", for an hour after the last: everyone passes
//     Turnstile (when its keys are set) or else every account takes one try a
//     minute; and the superadmins are emailed once.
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
  site: { limit: 30, window: QUARTER, networks: 5 },
  attackFor: HOUR,
} as const;

const pairKey = (addr: string, email: string): string => `login:${addr}:${email.trim().toLowerCase()}`;
const ipKey = (addr: string): string => `login-ip:${addr}`;
const networkKey = (net: string): string => `login-net:${net}`;
const SITE_KEY = "login-site";
const SITE_NETS_KEY = "login-site-nets";
const ATTACK_KEY = "login-attack";

/** Is the whole site's sign-in in attack mode right now? */
export async function attackMode(): Promise<boolean> {
  return (await windowLeft(ATTACK_KEY, LIMITS.attackFor)) > 0;
}

/** Does a sign-in (and a reset request) need a Turnstile token now? */
export async function turnstileRequired(): Promise<boolean> {
  return turnstileConfigured() && (await attackMode());
}

/** The Turnstile check for a form that must pass it in attack mode:
 *  "not-needed" outside it; otherwise Cloudflare's verdict. */
export async function turnstileCheck(form: FormData, ip: string, action: string): Promise<TurnstileResult | "not-needed"> {
  if (!(await turnstileRequired())) return "not-needed";
  return verifyTurnstile(form.get("cf-turnstile-response"), ip, action);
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
 * Turnstile could not be reached in attack mode (the account's one-a-minute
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

  const blocked = Math.max(await windowLeft(`block:${ipKey(addr)}`, HOUR), net ? await windowLeft(`block:${networkKey(net)}`, HOUR) : 0);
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
  const device = opts.device && deviceCookieValid(opts.device, email) ? deviceKey(opts.device) : null;
  const deviceOk = device ? await take(device, LIMITS.device.limit, LIMITS.device.window) : false;
  if (!deviceOk) {
    const hourOk = await take(acct, LIMITS.accountHour.limit, LIMITS.accountHour.window);
    const dayOk = await take(`${acct}:day`, LIMITS.accountDay.limit, LIMITS.accountDay.window);
    // With no Turnstile keys (or no answer from Cloudflare), attack mode is
    // the one-a-minute lane for every account.
    const attackLane = opts.degraded === true || (!turnstileConfigured() && (await attackMode()));
    const lane = !dayOk ? { key: `${acct}:slow-day`, window: QUARTER } : !hourOk ? { key: `${acct}:slow`, window: MINUTE } : attackLane ? { key: `${acct}:attack`, window: MINUTE } : null;
    if (lane && !(await consume(lane.key, 1, lane.window))) return refuse(await windowLeft(lane.key, lane.window));
  }

  return {
    wait: 0,
    settle: async (correct) => {
      if (correct) {
        await clearLimit(pair);
        await clearAccountLimits(email);
        await Promise.all([ipKey(addr), ...(net ? [networkKey(net)] : []), ...(device ? [device] : [])].map((k) => refund(k)));
      } else {
        await recordSiteFailure(ip);
      }
    },
  };
}

/** A wrong password: feed the whole-site count, and trip attack mode when it
 *  has passed its threshold from at least five different networks (two
 *  addresses, or a morning of honest typos, are no attack). */
async function recordSiteFailure(ip: string): Promise<void> {
  const failures = await hit(SITE_KEY, LIMITS.site.window);
  if ((await hit(`login-site-net:${networkOf(ip) ?? "unknown"}`, LIMITS.site.window)) === 1) await hit(SITE_NETS_KEY, LIMITS.site.window);
  if (failures <= LIMITS.site.limit || !(await isLimited(SITE_NETS_KEY, LIMITS.site.networks, LIMITS.site.window))) return;
  // One statement: only the request that starts attack mode announces it.
  if (await refreshBlock(ATTACK_KEY, LIMITS.attackFor)) await announceAttack();
}

/** A try at an account from a signed-in session (a current-password guess when
 *  changing a password): the account-wide lanes only. */
export async function accountAttempt(email: string): Promise<{ wait: number; settle: (correct: boolean) => Promise<void> }> {
  const acct = loginAccountKey(email);
  const hourOk = await consume(acct, LIMITS.accountHour.limit, LIMITS.accountHour.window);
  const dayOk = await consume(`${acct}:day`, LIMITS.accountDay.limit, LIMITS.accountDay.window);
  const lane = !dayOk ? { key: `${acct}:slow-day`, window: QUARTER } : !hourOk ? { key: `${acct}:slow`, window: MINUTE } : null;
  if (lane && !(await consume(lane.key, 1, lane.window))) return { wait: Math.max(await windowLeft(lane.key, lane.window), 1), settle: async () => {} };
  return { wait: 0, settle: async (correct) => void (correct && (await clearAccountLimits(email))) };
}

async function announceAttack(): Promise<void> {
  const effect = turnstileConfigured()
    ? "Every sign-in and password reset request now has to pass a Cloudflare check, until an hour after the failures stop."
    : "Cloudflare Turnstile is not set up, so every account now takes one sign-in try a minute, until an hour after the failures stop.";
  console.error(`[sign-in-guard] attack mode on: over ${LIMITS.site.limit} failed sign-ins in 15 minutes from ${LIMITS.site.networks} or more networks`);
  try {
    const { sendStaffNotice } = await import("./staff-change-notice.js");
    await sendStaffNotice({ headline: "Sign-in is under attack", what: `More than ${LIMITS.site.limit} failed sign-ins across the site in 15 minutes, from ${LIMITS.site.networks} or more networks. ${effect}`, at: new Date() });
  } catch (err) {
    console.error("[sign-in-guard] alert not sent:", err instanceof Error ? err.message : err);
  }
}
