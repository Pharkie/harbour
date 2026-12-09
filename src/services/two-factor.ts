import { createHash, randomBytes } from "node:crypto";

import { and, eq, isNotNull, isNull, lt, ne, or } from "drizzle-orm";
import * as OTPAuth from "otpauth";
import QRCode from "qrcode";

import { db } from "../db/client.js";
import { env } from "../lib/env.js";
import { nameOf } from "../lib/member-name.js";
import { rolesOf, type Who } from "../lib/capabilities.js";
import { ORG_NAME } from "../lib/org.js";
import { apiKeys, loginChallenges, memberTwoFactor, members, oauthTokens, sessions, twoFactorBackupCodes } from "../db/schema/index.js";
import { assertSuperadmin, ServiceError, type Actor } from "./authz.js";
import { decryptWith, encryptWith, isEncrypted, parseKey } from "./secret-box.js";

// Two-factor auth (TOTP). The second factor is an authenticator-app code (no SMS,
// no email: offline and self-contained). Enrol, scan the QR, confirm a code: 2FA
// is active with one-time backup codes. The sign-in flow inserts a code step
// after the password (services/auth and the login routes). Secrets are stored
// reversibly (required to verify) in the access-controlled DB.

const ISSUER = ORG_NAME; // shown next to the code in the authenticator app
const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

// Encrypt the TOTP secret at rest with a server key (TWO_FACTOR_KEY, 32 bytes as
// 64-hex or base64), so a DB leak alone can't generate codes: the key lives only
// in the box env. AES-256-GCM. Without a key (dev / test) the secret is stored
// as-is; the "enc:v1:" prefix marks encrypted values, so reads handle both. The
// cipher lives in services/secret-box.ts, shared with extension credentials;
// its format and prefix must not change, or existing rows stop decrypting.
const TWO_FACTOR_KEY: Buffer | null = (() => {
  const raw = env("TWO_FACTOR_KEY");
  if (!raw) {
    // Legit in dev/test (plaintext mode). In production this is a SILENT security
    // downgrade — surface it loudly in the logs rather than fail quietly.
    console.warn("[2fa] TWO_FACTOR_KEY is not set — TOTP secrets are stored UNENCRYPTED at rest. Set it in production (openssl rand -hex 32).");
    return null;
  }
  // Set but malformed = the operator INTENDED encryption and mis-entered the key.
  // parseKey throws, which fails closed at boot (caught by the deploy
  // health-check) rather than silently storing plaintext.
  return parseKey(raw, "[2fa] TWO_FACTOR_KEY");
})();

const encryptSecret = (plain: string): string => encryptWith(TWO_FACTOR_KEY, plain);
const decryptSecret = (stored: string): string => decryptWith(TWO_FACTOR_KEY, stored, "TWO_FACTOR_KEY");
const CODE_RE = /^\d{6}$/;
// Normalise a typed backup code: case- and separator-insensitive.
const normaliseBackup = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function totp(secret: string, label: string): OTPAuth.TOTP {
  return new OTPAuth.TOTP({ issuer: ISSUER, label, algorithm: "SHA1", digits: 6, period: 30, secret: OTPAuth.Secret.fromBase32(secret) });
}
/** The time step a code was made at, or null for no match. */
function totpStep(storedSecret: string, code: string): number | null {
  const t = code.trim();
  if (!CODE_RE.test(t)) return null;
  let secret: string;
  try {
    secret = decryptSecret(storedSecret);
  } catch {
    return null; // undecryptable (key lost/changed) → no valid code; recover via admin reset
  }
  // One reading of the clock for both the match and the step it names, so a
  // step boundary between two readings cannot shift the step claimed.
  const now = Date.now();
  const delta = totp(secret, "x").validate({ token: t, timestamp: now, window: 1 }); // ±1 step for clock drift
  return delta === null ? null : Math.floor(now / 30_000) + delta;
}
function checkTotp(storedSecret: string, code: string): boolean {
  return totpStep(storedSecret, code) !== null;
}

/** Re-encrypt any 2FA secret still stored in the clear (enrolled before
 *  TWO_FACTOR_KEY was active). Idempotent — already-encrypted rows are skipped, and
 *  with no key it's a no-op (never downgrades). Run on the box where the key is set;
 *  wired into the deploy. Returns how many were re-encrypted. */
export async function encryptStoredSecrets(): Promise<number> {
  if (!TWO_FACTOR_KEY) return 0;
  const rows = await db.select({ memberId: memberTwoFactor.memberId, secret: memberTwoFactor.secret }).from(memberTwoFactor);
  let n = 0;
  for (const r of rows) {
    if (isEncrypted(r.secret)) continue;
    await db.update(memberTwoFactor).set({ secret: encryptSecret(r.secret) }).where(eq(memberTwoFactor.memberId, r.memberId));
    n++;
  }
  return n;
}

/** Is 2FA active (confirmed) for this member? */
export async function isTwoFactorEnabled(memberId: string): Promise<boolean> {
  const [row] = await db.select({ c: memberTwoFactor.confirmedAt }).from(memberTwoFactor).where(eq(memberTwoFactor.memberId, memberId)).limit(1);
  return Boolean(row?.c);
}

export type TwoFactorStatus = { enabled: boolean; pending: boolean };
export async function twoFactorStatus(actor: Actor): Promise<TwoFactorStatus> {
  if (!actor?.id) return { enabled: false, pending: false };
  const [row] = await db.select().from(memberTwoFactor).where(eq(memberTwoFactor.memberId, actor.id)).limit(1);
  return { enabled: Boolean(row?.confirmedAt), pending: Boolean(row && !row.confirmedAt) };
}

/** Begin (or restart) enrolment: mint a fresh unconfirmed secret, return the
 *  otpauth URI + a QR SVG to scan. Replaces any prior unconfirmed enrolment. */
export async function startEnrolment(actor: Actor): Promise<{ secret: string; uri: string; qrSvg: string }> {
  if (!actor?.id) throw new ServiceError("forbidden", "Sign in first.");
  if (await isTwoFactorEnabled(actor.id)) throw new ServiceError("invalid", "Two-factor is already on — disable it first to re-enrol.");
  const [m] = await db.select({ email: members.email }).from(members).where(eq(members.id, actor.id)).limit(1);
  if (!m) throw new ServiceError("not_found", "Member not found.");
  const secret = new OTPAuth.Secret({ size: 20 }).base32;
  const stored = encryptSecret(secret); // encrypted at rest when TWO_FACTOR_KEY is set
  await db
    .insert(memberTwoFactor)
    .values({ memberId: actor.id, secret: stored, confirmedAt: null })
    .onConflictDoUpdate({ target: memberTwoFactor.memberId, set: { secret: stored, confirmedAt: null, createdAt: new Date() } });
  const uri = totp(secret, m.email).toString();
  const qrSvg = await QRCode.toString(uri, { type: "svg", margin: 1 });
  return { secret, uri, qrSvg };
}

const BACKUP_COUNT = 10;
const newBackupCode = (): string => {
  const hex = randomBytes(4).toString("hex"); // 8 hex chars
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}`;
};
async function mintBackupCodes(memberId: string): Promise<string[]> {
  await db.delete(twoFactorBackupCodes).where(eq(twoFactorBackupCodes.memberId, memberId));
  const codes = Array.from({ length: BACKUP_COUNT }, newBackupCode);
  await db.insert(twoFactorBackupCodes).values(codes.map((c) => ({ memberId, codeHash: sha256(normaliseBackup(c)) })));
  return codes;
}

/** Confirm enrolment with an app code → activate 2FA + mint backup codes
 *  (returned ONCE in plaintext; only hashes are stored). */
export async function confirmEnrolment(actor: Actor, code: string): Promise<{ backupCodes: string[] }> {
  if (!actor?.id) throw new ServiceError("forbidden", "Sign in first.");
  const [row] = await db.select().from(memberTwoFactor).where(eq(memberTwoFactor.memberId, actor.id)).limit(1);
  if (!row) throw new ServiceError("invalid", "Start the setup first.");
  if (row.confirmedAt) throw new ServiceError("invalid", "Two-factor is already on.");
  if (!checkTotp(row.secret, code)) throw new ServiceError("invalid", "That code didn't match — check your phone's clock and enter the current code.");
  await db.update(memberTwoFactor).set({ confirmedAt: new Date() }).where(eq(memberTwoFactor.memberId, actor.id));
  return { backupCodes: await mintBackupCodes(actor.id) };
}

/** Regenerate backup codes (invalidates the old set). 2FA must be on. */
export async function regenerateBackupCodes(actor: Actor): Promise<{ backupCodes: string[] }> {
  if (!actor?.id || !(await isTwoFactorEnabled(actor.id))) throw new ServiceError("invalid", "Two-factor isn't on.");
  return { backupCodes: await mintBackupCodes(actor.id) };
}

/** What a code given at sign-in or as a step-up turned out to be. */
export type CodeUse = "ok" | "reused" | "wrong";

/**
 * Use a code: an authenticator code at a step later than the last one used
 * (`lastStepUp`, claimed in one statement, so two requests cannot both use
 * it), or an unused backup code (marked used in one statement, likewise).
 * 🛑 AN AUTHENTICATOR CODE IS TAKEN ONCE, at sign-in and as a step-up alike,
 * so one read over a shoulder cannot be used again; the same code again is
 * "reused", which callers answer without counting it as a wrong code.
 */
export async function useCode(memberId: string, code: string): Promise<CodeUse> {
  const [row] = await db.select().from(memberTwoFactor).where(eq(memberTwoFactor.memberId, memberId)).limit(1);
  if (!row?.confirmedAt) return "wrong";
  const step = totpStep(row.secret, code);
  if (step !== null) {
    const claimed = await db
      .update(memberTwoFactor)
      .set({ lastStepUp: step })
      .where(and(eq(memberTwoFactor.memberId, memberId), or(isNull(memberTwoFactor.lastStepUp), lt(memberTwoFactor.lastStepUp, step))))
      .returning({ id: memberTwoFactor.memberId });
    return claimed.length > 0 ? "ok" : "reused";
  }
  if (!normaliseBackup(code)) return "wrong";
  const used = await db
    .update(twoFactorBackupCodes)
    .set({ usedAt: new Date() })
    .where(and(eq(twoFactorBackupCodes.memberId, memberId), eq(twoFactorBackupCodes.codeHash, sha256(normaliseBackup(code))), isNull(twoFactorBackupCodes.usedAt)))
    .returning({ id: twoFactorBackupCodes.id });
  return used.length > 0 ? "ok" : "wrong";
}

/** True when `code` is a code `useCode` takes (and it is then used). */
export async function verifyForMember(memberId: string, code: string): Promise<boolean> {
  return (await useCode(memberId, code)) === "ok";
}

// ── Step-up codes: a signed-in person proving it is them again ──────────────
//
// Making, rolling or widening an API key, and turning two-factor off, ask for
// a fresh code from someone already signed in. 🛑 THROTTLED AS SIGN-IN'S
// SECOND STEP IS (api/auth/login-2fa.ts): per person and per address, each
// attempt counted BEFORE it is judged, so a burst of parallel requests cannot
// all slip under the limit, and given back when it was not a wrong code or
// when the other count refused it. Every wrong code is audited.

const STEP_UP_WINDOW = 15 * 60;
const STEP_UP_LIMIT = 10;
export type StepUpPurpose = "api_key_create" | "api_key_roll" | "api_key_widen" | "two_factor_off";

/** The answer to a code already used, at sign-in and as a step-up. */
export const CODE_REUSED = "That code has been used. Wait for the next code and enter that.";

export async function verifyStepUp(actor: Actor, code: string, opts: { ip?: string | null; purpose: StepUpPurpose; wrong?: string }): Promise<void> {
  if (!actor?.id) throw new ServiceError("forbidden", "Sign in first.");
  // Nothing to step up with: refused before anything is counted, so a member
  // without two-factor cannot fill the address's counter.
  if (!(await isTwoFactorEnabled(actor.id))) throw new ServiceError("invalid", "Set up two-factor authentication first.");
  const { consume, clearLimit, refund } = await import("./rate-limit.js");
  const memberKey = `2fa-member:${actor.id}`;
  const ipKey = `2fa:${opts.ip ?? "unknown"}`;
  const memberOk = await consume(memberKey, STEP_UP_LIMIT, STEP_UP_WINDOW);
  const ipOk = await consume(ipKey, STEP_UP_LIMIT, STEP_UP_WINDOW);
  if (!memberOk || !ipOk) {
    // Refused: give back the count still under its limit (as at sign-in).
    if (memberOk) await refund(memberKey);
    if (ipOk) await refund(ipKey);
    throw new ServiceError("rate_limited", "Too many codes tried. Wait 15 minutes and try again.");
  }
  const use = await useCode(actor.id, code);
  if (use === "ok") {
    await clearLimit(memberKey);
    await refund(ipKey);
    return;
  }
  if (use === "reused") {
    await refund(memberKey);
    await refund(ipKey);
    throw new ServiceError("invalid", CODE_REUSED);
  }
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action: "auth.2fa_step_up_failed", subjectId: actor.id, detail: { purpose: opts.purpose, ip: opts.ip ?? null } });
  throw new ServiceError("invalid", opts.wrong ?? "That code didn't match.");
}

/** Disable 2FA — requires a current code (or backup code), so a hijacked session
 *  can't silently turn it off. */
export async function disableTwoFactor(actor: Actor, code: string, ip?: string | null): Promise<void> {
  if (!actor?.id) throw new ServiceError("forbidden", "Sign in first.");
  if (!(await isTwoFactorEnabled(actor.id))) throw new ServiceError("invalid", "Two-factor isn't on.");
  await verifyStepUp(actor, code, { ip, purpose: "two_factor_off", wrong: "Enter a current code (or a backup code) to turn off two-factor." });
  await db.delete(memberTwoFactor).where(eq(memberTwoFactor.memberId, actor.id));
  await db.delete(twoFactorBackupCodes).where(eq(twoFactorBackupCodes.memberId, actor.id));
}

/** Superadmin: clear another member's 2FA (lost device + lost backup codes).
 *
 *  🛑 In one transaction it also ends what the old factor was guarding: their
 *  sessions and Outline sign-in tokens (so a live session cannot enrol a new
 *  factor and mint a key), and every live API key, paused in the SUPERADMIN's
 *  name. Only a superadmin resumes a key so paused (`setApiKeyPaused`), so
 *  neither a stolen session nor the password alone lifts it; the owner's way
 *  back is a new key once they have signed in and enrolled again. */
export async function adminResetTwoFactor(actor: Actor, memberId: string): Promise<void> {
  assertSuperadmin(actor);
  const { recordAuditIn } = await import("./audit.js");
  const { liveKeysOf, pauseKeys } = await import("./api-keys.js");
  let auditId: string | undefined;
  await db.transaction(async (tx) => {
    await tx.delete(memberTwoFactor).where(eq(memberTwoFactor.memberId, memberId));
    await tx.delete(twoFactorBackupCodes).where(eq(twoFactorBackupCodes.memberId, memberId));
    await tx.delete(sessions).where(eq(sessions.memberId, memberId));
    await tx.delete(oauthTokens).where(eq(oauthTokens.memberId, memberId));
    const keys = await liveKeysOf(tx, memberId);
    await pauseKeys(tx, actor, keys);
    // A key the owner paused earlier is theirs to resume, which a stolen session
    // could do: take it over, leaving its pause time as it was.
    const by = actor?.id ?? null;
    const restamped = await tx
      .update(apiKeys)
      .set({ pausedBy: by })
      .where(and(eq(apiKeys.memberId, memberId), isNotNull(apiKeys.pausedAt), isNull(apiKeys.revokedAt), or(isNull(apiKeys.pausedBy), by ? ne(apiKeys.pausedBy, by) : undefined)))
      .returning({ id: apiKeys.id });
    // Removing someone's second factor is a security-relevant act on their account —
    // legitimate when they've lost their phone, and exactly what an attacker with
    // admin access would do first. It must leave a trace either way.
    auditId = await recordAuditIn(tx, { actor, action: "member.2fa_reset", subjectId: memberId, detail: { apiKeysPaused: keys.length, apiKeysRestamped: restamped.length } });
  });
  // Committed: the superadmins are told (services/staff-change-notice.ts).
  const { announceAudit } = await import("./audit.js");
  void announceAudit(auditId, "member.2fa_reset");
}

// ── Login challenge: the password→2FA handoff between the two sign-in steps ───
const CHALLENGE_TTL_MS = 10 * 60 * 1000;
export const CHALLENGE_COOKIE = "harbour_2fa";

/** After the password passes for a 2FA member, mint a single-use challenge token
 *  (only its hash is stored) carried in a short-lived cookie. */
export async function createLoginChallenge(memberId: string): Promise<string> {
  const token = randomBytes(24).toString("base64url");
  await db.insert(loginChallenges).values({ id: sha256(token), memberId, expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS) });
  return token;
}

/** Validate a challenge token → the memberId, or null if unknown/expired. Does NOT
 *  delete it (so a wrong code can be retried within the window); call
 *  clearLoginChallenge on success. */
export async function peekLoginChallenge(token: string): Promise<string | null> {
  const [row] = await db.select().from(loginChallenges).where(eq(loginChallenges.id, sha256(token))).limit(1);
  if (!row) return null;
  return row.expiresAt.getTime() < Date.now() ? null : row.memberId;
}

/** Delete a challenge token (on a successful second step). */
export async function clearLoginChallenge(token: string): Promise<void> {
  await db.delete(loginChallenges).where(eq(loginChallenges.id, sha256(token)));
}

// ── Staff policy ─────────────────────────────────────────────────────────────

/** API paths an unenrolled staff member must still reach — otherwise the
 *  requirement locks them out of the very screens that let them comply. */
const TWO_FACTOR_SETUP_PREFIXES = [
  "/api/account", // their OWN account — enrolment, and the member site they are also a member of
  // The welcome steps a member walks on first sign-in. Every route under it
  // acts on `locals.actor` alone (details, email preferences, their own
  // listing, photo and card), the same rule as /api/account. A staff member is
  // welcomed as a member first.
  "/api/welcome",
  "/api/auth/logout", // otherwise an unenrolled staff member can't even sign out
  "/api/health",
];

/** Prefix match on SEGMENT boundaries: "/api/auth/logout" must not also exempt a
 *  future "/api/auth/logout-everywhere", and "/api/health" must not exempt
 *  "/api/healthz-detailed". Exact path, or the prefix followed by "/". */
const isSetupPath = (pathname: string): boolean =>
  TWO_FACTOR_SETUP_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));

/** True for a person who must set two-factor up before going on: the
 *  requirement is switched on for them and they have not enrolled. The ONE rule
 *  the welcome flow and the welcome email both ask; `who` is read when omitted. */
export async function mustSetUpTwoFactor(memberId: string, who?: Who): Promise<boolean> {
  if (env("STAFF_2FA_REQUIRED") !== "true") return false;
  if (who === undefined) who = (await (await import("./staff-roles.js")).rolesOfMember(memberId)) as Who;
  if (rolesOf(who).length === 0) return false;
  return !(await isTwoFactorEnabled(memberId));
}

/**
 * True when a request must be refused for want of staff two-factor.
 *
 * Enforced on the API and not only on the admin page: the admin is a client-side
 * SPA whose shell holds no data, and every piece of member PII arrives over
 * /api/**. Gating the shell alone would leave the API open.
 *
 * API-only: a browser hitting a PAGE wants the enrolment screen, not a JSON 403,
 * and blocking public pages would fence a staff member out of the member site
 * they also belong to.
 *
 * 🛑 Which is why `/api/account/**` is exempt: the member site loads its content
 * over the API (photo, details, email preferences, work locations,
 * accreditation), and refusing it breaks their own account pages silently. It is
 * safe because every route under it acts on `locals.actor`, the signed-in
 * member's own record. The admin surface (`/api/members/**`, `/api/campaigns/**`,
 * everything else) stays shut.
 */
export async function staffApiNeedsTwoFactor(memberId: string, who: Who, pathname: string): Promise<boolean> {
  if (env("STAFF_2FA_REQUIRED") !== "true") return false;
  if (rolesOf(who).length === 0) return false;
  if (!pathname.startsWith("/api/")) return false;
  if (isSetupPath(pathname)) return false;
  // Their own headshot on their own account page. `/api/members/**` is the ADMIN
  // surface and stays gated — this exempts exactly one object, the requester's
  // own, matched against their id rather than by shape.
  if (pathname === `/api/members/${memberId}/photo`) return false;
  return !(await isTwoFactorEnabled(memberId));
}

/** Who an account is, for a notice to the superadmins: the name made safe for
 *  the notice, never the address (staff-change-notice.ts). */
export async function accountLabel(memberId: string): Promise<string> {
  const { noticeText, NO_NAME } = await import("./staff-change-notice.js");
  const [m] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(eq(members.id, memberId)).limit(1);
  return m ? noticeText(nameOf(m)) : NO_NAME;
}
