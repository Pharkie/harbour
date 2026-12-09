import { env } from "../lib/env.js";

// Cloudflare Turnstile, for the sign-in checks that switch on while sign-in is
// under attack (services/sign-in-guard.ts). With no keys configured
// `turnstileConfigured()` is false and the guard falls back to the slow lane for
// every account, so nothing here is needed to run.
//
// The widget's keys: TURNSTILE_SITE_KEY (public) and TURNSTILE_SECRET_KEY.
// Cloudflare's published always-pass test pair works locally:
//   site 1x00000000000000000000AA   secret 1x0000000000000000000000000000000AA

export const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js";
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export const turnstileSiteKey = (): string | undefined => env("TURNSTILE_SITE_KEY");
export const turnstileConfigured = (): boolean => Boolean(env("TURNSTILE_SITE_KEY") && env("TURNSTILE_SECRET_KEY"));

/** True only when Cloudflare says the token is good for this action. Any
 *  trouble (no token, Cloudflare unreachable, a refusal) is false: while sign-in
 *  is under attack the check fails closed. */
export async function verifyTurnstile(token: unknown, ip: string, action: string): Promise<boolean> {
  const secret = env("TURNSTILE_SECRET_KEY");
  if (!secret || typeof token !== "string" || token.length === 0 || token.length > 2048) return false;
  try {
    const res = await fetch(SITEVERIFY, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({ secret, response: token, ...(ip !== "unknown" ? { remoteip: ip } : {}) }),
    });
    if (!res.ok) throw new Error(`siteverify ${res.status}`);
    const result = (await res.json()) as { success?: boolean; action?: string };
    return result.success === true && (result.action === undefined || result.action === "" || result.action === action);
  } catch (err) {
    console.error("turnstile siteverify failed (refusing):", err instanceof Error ? err.message : err);
    return false;
  }
}
