import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

import { and, eq, ne } from "drizzle-orm";

import { db } from "../db/client.js";
import { authCredentials, members, sessions } from "../db/schema/index.js";
import type { StaffRole } from "../lib/capabilities.js";
import { nameOf } from "../lib/member-name.js";
import { canSignIn } from "./member-archive.js";
import { heldRoles, rolesFrom } from "./staff-roles.js";
import type { Actor, Role } from "./authz.js";

// Session-based auth on the Lucia/Oslo reference pattern (not the deprecated
// lucia package): a random session token in an httpOnly cookie, with only the
// token's SHA-256 hash stored as the session id, so a DB leak can't be used to
// hijack sessions. Passwords are scrypt-hashed (node:crypto, no external dep).
// D3: email/password; OAuth can be added on the same tables.

export const SESSION_COOKIE = "harbour_session";
const DAY = 86_400_000;
const SESSION_TTL = 30 * DAY;
const RENEW_WITHIN = 15 * DAY; // sliding window: extend when less than this remains

export type { Role };
/** `role` is their top role and `roles` every staff role they hold (none for a
 *  member); their access is the sum of `roles`. `name` is `nameOf` the record,
 *  the one to show; the pair is there for a salutation and initials. */
export type SessionMember = { id: string; name: string; firstName: string; lastName: string; email: string; role: Role; roles: StaffRole[] };

// ── Passwords (scrypt) ─────────────────────────────────────────────────────

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const dk = scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${dk}`;
}

export function verifyPassword(stored: string, password: string): boolean {
  const [salt, dk] = stored.split(":");
  if (!salt || !dk) return false;
  const expected = Buffer.from(dk, "hex");
  const actual = scryptSync(password, salt, expected.length);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** A hash of nothing anybody knows, made once per process. A sign-in for an
 *  address with no password behind it is checked against this, so it costs the
 *  same scrypt as a real one and the answer's timing does not say whether the
 *  address is on file. */
let dummyHash: string | null = null;
const burnVerify = (password: string): void => {
  dummyHash ??= hashPassword(randomBytes(16).toString("hex"));
  verifyPassword(dummyHash, password);
};

// ── Sessions ───────────────────────────────────────────────────────────────

export const generateSessionToken = (): string => randomBytes(24).toString("base64url");
const sessionId = (token: string): string => createHash("sha256").update(token).digest("hex");

export async function createSession(memberId: string): Promise<{ token: string; expiresAt: Date }> {
  const token = generateSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL);
  await db.insert(sessions).values({ id: sessionId(token), memberId, expiresAt });
  return { token, expiresAt };
}

/** Validate a cookie token → the member, with sliding expiry. null if invalid/expired. */
export async function validateSessionToken(token: string): Promise<SessionMember | null> {
  const id = sessionId(token);
  const [row] = await db
    .select({
      expiresAt: sessions.expiresAt,
      id: members.id,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
      email: members.email,
      held: heldRoles,
      deletedAt: members.deletedAt,
      filingState: members.filingState,
    })
    .from(sessions)
    .innerJoin(members, eq(members.id, sessions.memberId))
    .where(eq(sessions.id, id))
    .limit(1);
  // 🛑 Archiving ends a live session, not just the next sign-in. Checked on every
  // request rather than by deleting rows at archive time, so any future way to
  // archive somebody inherits it without remembering a delete-their-sessions call.
  if (!row || row.deletedAt || !canSignIn(row)) return null;
  if (row.expiresAt.getTime() < Date.now()) {
    await db.delete(sessions).where(eq(sessions.id, id));
    return null;
  }
  if (row.expiresAt.getTime() - Date.now() < RENEW_WITHIN) {
    await db.update(sessions).set({ expiresAt: new Date(Date.now() + SESSION_TTL) }).where(eq(sessions.id, id));
  }
  return { id: row.id, name: nameOf(row), firstName: row.firstName, lastName: row.lastName, email: row.email, ...rolesFrom(row.held) };
}

export async function invalidateSessionToken(token: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.id, sessionId(token)));
}

/**
 * Sign this member out everywhere EXCEPT the session doing the asking.
 *
 * A password change is the same security event as a reset (which ends every
 * session, password-reset.ts): "change my password" is what someone reaches for
 * when they think another person is in their account.
 *
 * `keepToken` is the caller's own cookie, so they stay in the tab they are in.
 * Pass nothing to end them all.
 *
 * Returns how many LIVE sessions were ended, so a caller can tell the member. It
 * deletes expired rows too but does not count them: sessions are cleaned up
 * lazily, so a member can carry a long tail of dead ones.
 */
export async function invalidateOtherSessions(memberId: string, keepToken?: string | null): Promise<number> {
  const keep = keepToken ? sessionId(keepToken) : null;
  const gone = await db
    .delete(sessions)
    .where(keep ? and(eq(sessions.memberId, memberId), ne(sessions.id, keep)) : eq(sessions.memberId, memberId))
    .returning({ expiresAt: sessions.expiresAt });
  const now = Date.now();
  return gone.filter((r) => r.expiresAt.getTime() > now).length;
}

// ── Login ────────────────────────────────────────────────────────────────

/** Verify email + password against the stored credential. null on any failure. */
export async function findLoginMember(email: string, password: string): Promise<SessionMember | null> {
  const normalised = email.trim().toLowerCase();
  if (!normalised || !password) return null;
  const [m] = await db
    .select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email, held: heldRoles, deletedAt: members.deletedAt, filingState: members.filingState })
    .from(members)
    .where(eq(members.email, normalised))
    .limit(1);
  // 🛑 An archived record cannot sign in. It fails the same way as a wrong
  // password, deliberately: an archived person's address must not become a way
  // to find out they exist.
  if (!m || m.deletedAt || !canSignIn(m)) {
    burnVerify(password);
    return null;
  }
  const [cred] = await db
    .select({ hashedPassword: authCredentials.hashedPassword })
    .from(authCredentials)
    .where(and(eq(authCredentials.memberId, m.id), eq(authCredentials.type, "password")))
    .limit(1);
  if (!cred?.hashedPassword) {
    burnVerify(password);
    return null;
  }
  if (!verifyPassword(cred.hashedPassword, password)) return null;
  return { id: m.id, name: nameOf(m), firstName: m.firstName, lastName: m.lastName, email: m.email, ...rolesFrom(m.held) };
}

/**
 * The staff account behind an address, if there is one. Used by the login route
 * to decide whether an attempt is worth auditing.
 *
 * Deliberately NOT a "does this account exist" oracle for anybody else: it is
 * called after the redirect has already been decided, and its answer only ever
 * reaches the audit log. Returns null for a member, a deleted record, and an
 * address nobody holds — the caller cannot tell those three apart.
 */
export async function staffAccountFor(email: string): Promise<NonNullable<Actor> | null> {
  const normalised = email.trim().toLowerCase();
  if (!normalised) return null;
  const [m] = await db
    .select({ id: members.id, held: heldRoles, deletedAt: members.deletedAt })
    .from(members)
    .where(eq(members.email, normalised))
    .limit(1);
  const who = m && !m.deletedAt ? rolesFrom(m.held) : null;
  return m && who && who.roles.length > 0 ? { id: m.id, ...who } : null;
}

/** Same contract as staffAccountFor, keyed by id — for the 2FA step, which
 *  holds a memberId from the challenge rather than a typed address. Null for
 *  non-staff and deleted records; the answer only ever reaches the audit log. */
export async function staffAccountById(id: string): Promise<NonNullable<Actor> | null> {
  const [m] = await db
    .select({ id: members.id, held: heldRoles, deletedAt: members.deletedAt })
    .from(members)
    .where(eq(members.id, id))
    .limit(1);
  const who = m && !m.deletedAt ? rolesFrom(m.held) : null;
  return m && who && who.roles.length > 0 ? { id: m.id, ...who } : null;
}

/** The service-layer actor for a session member (or null when signed out). Any
 *  legacy/unknown role (e.g. the retired `exco`) is no role, so a stray DB
 *  value can never grant access (`resolveRoles`). */
export const actorFor = (member: SessionMember | null): Actor => (member ? { id: member.id, role: member.role, roles: member.roles } : null);
