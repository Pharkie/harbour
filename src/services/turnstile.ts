import { env } from "../lib/env.js";
import { refreshBlock } from "./rate-limit.js";

// Cloudflare Turnstile, the check on sign-in, a password reset request and a
// welcome-link request (services/sign-in-guard.ts), always on once both keys are
// set. With no keys `turnstileConfigured()` is false and there is no check, so
// nothing here is needed to run.
//
// The widget's keys: TURNSTILE_SITE_KEY (public) and TURNSTILE_SECRET_KEY.
// Cloudflare's published always-pass test pair works locally:
//   site 1x00000000000000000000AA   secret 1x0000000000000000000000000000000AA

export const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js";
const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export const turnstileSiteKey = (): string | undefined => env("TURNSTILE_SITE_KEY");
export const turnstileConfigured = (): boolean => Boolean(env("TURNSTILE_SITE_KEY") && env("TURNSTILE_SECRET_KEY"));

export type TurnstileResult = "pass" | "fail" | "unreachable";

/** What Cloudflare says of the token. "fail" is a refusal (no token, a bad or
 *  reused one, the wrong action); "unreachable" is trouble getting an answer
 *  (a network error, a non-answer), which the caller must not treat as the
 *  visitor's fault. */
export async function verifyTurnstile(token: unknown, ip: string, action: string): Promise<TurnstileResult> {
  const secret = env("TURNSTILE_SECRET_KEY");
  if (!secret || typeof token !== "string" || token.length === 0 || token.length > 2048) return "fail";
  try {
    const res = await fetch(SITEVERIFY, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({ secret, response: token, ...(ip !== "unknown" ? { remoteip: ip } : {}) }),
    });
    if (!res.ok) throw new Error(`siteverify ${res.status}`);
    const result = (await res.json()) as { success?: boolean; action?: string; "error-codes"?: string[] };
    // 🛑 A wrong or rotated SECRET answers 200 with success:false. That is our
    // configuration failing, not the visitor: read as a refusal it would turn
    // every member away. Treat it as no answer (the account's one-a-minute lane)
    // and say so loudly.
    const codes = result["error-codes"] ?? [];
    if (codes.some((c) => c === "invalid-input-secret" || c === "missing-input-secret")) {
      await tellSuperadmins(codes);
      throw new Error(`TURNSTILE_SECRET_KEY IS REJECTED BY CLOUDFLARE (${codes.join(", ")}): fix or rotate it; sign-ins are on the slow lane meanwhile`);
    }
    // Cloudflare's own trouble, likewise not the visitor's fault.
    if (codes.includes("internal-error")) throw new Error("siteverify internal-error");
    // The action must match; only Cloudflare's published test secrets (which
    // return none) may leave it out.
    const testSecret = /^[123]x0{20,}/.test(secret);
    const actionOk = result.action === action || (testSecret && !result.action);
    return result.success === true && actionOk ? "pass" : "fail";
  } catch (err) {
    console.error("turnstile siteverify unreachable:", err instanceof Error ? err.message : err);
    return "unreachable";
  }
}

/** One email an hour to the superadmins while the secret is rejected: with it
 *  wrong, the reset and welcome-link requests have no lane to fall back to, so
 *  somebody has to fix it. */
async function tellSuperadmins(codes: string[]): Promise<void> {
  try {
    if (!(await refreshBlock("turnstile-secret-alert", 3600))) return;
    const { sendStaffNotice } = await import("./staff-change-notice.js");
    await sendStaffNotice({ headline: "The sign-in security check is not working", what: `Cloudflare rejects Harbour's Turnstile secret (${codes.join(", ")}). Sign-ins are held to one try a minute per account, and password reset and welcome-link requests are not being checked, until TURNSTILE_SECRET_KEY is corrected.`, at: new Date() });
  } catch (err) {
    console.error("turnstile: alert not sent:", err instanceof Error ? err.message : err);
  }
}
