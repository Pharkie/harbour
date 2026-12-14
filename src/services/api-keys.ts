import { createHash, randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

import { and, count, desc, eq, gt, inArray, isNull, or, sql, type SQL } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { aiAccess, apiKeyHolds, apiKeys, appSettings, members } from "../db/schema/index.js";
import { API_KEY_EXPIRY_CHOICES, API_KEY_LIMITS, API_KEY_LONGEST_DAYS, API_KEY_PREFIX } from "../lib/api-key-limits.js";
import { CORE_KEY_GRANTS, ceilingOf, KEY_CAPABILITIES, KEY_CAPABILITY_LABELS, parseKeyGrants, widens, type KeyGrants } from "../lib/api-key-grants.js";
import { grantOf, holdsRole, rolesOf, type AccessLevel, type Capability, type StaffRole } from "../lib/capabilities.js";
import { nameOf } from "../lib/member-name.js";
import type { SessionMember } from "./auth.js";
import { assertNotViaKey, assertSuperadmin, ServiceError, type Actor } from "./authz.js";
import { canSignIn } from "./member-archive.js";
import { heldRoles, rolesFrom } from "./staff-roles.js";
import { isTwoFactorEnabled, verifyStepUp } from "./two-factor.js";

// API keys for AI agents (Agentic Harbour).
//
// A key acts as the member of staff who made it, within their role: the
// middleware turns `Authorization: Bearer <key>` into the same actor a session
// cookie gives, plus `viaKey`. Read-write, because ordinary edits are the point;
// services/api-key-guard.ts is the detection layer in front of it.
//
// Who may hold one: staff a superadmin has given "AI access" (a row in
// `ai_access`). Making one needs a fresh two-factor code. Only the SHA-256 of
// the secret is stored; the secret is shown once.

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const PREFIX_SHOWN = API_KEY_PREFIX.length + 6;

/** The key behind the current request, for code that has no actor to hand
 *  (`recordAudit` falls back to it). Set by the middleware around a keyed
 *  request; empty for a cookie session. `flight` is the request's in-flight
 *  place (services/api-key-guard.ts `KeyFlight`). */
export const requestKey = new AsyncLocalStorage<{ id: string; name: string; peopleCounted?: boolean; flight?: { claimAlone: () => boolean } }>();

export type ApiKeyView = {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  paused: boolean;
  /** The key's own permissions (lib/api-key-grants.ts). */
  grants: KeyGrants;
  /** Emails it scheduled that have not gone: held while it is paused,
   *  cancelled when it is deleted. */
  scheduledSends: number;
};

const toView = (r: typeof apiKeys.$inferSelect, scheduledSends = 0): ApiKeyView => ({
  id: r.id,
  name: r.name,
  prefix: r.prefix,
  createdAt: r.createdAt.toISOString(),
  expiresAt: r.expiresAt?.toISOString() ?? null,
  lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
  paused: Boolean(r.pausedAt),
  grants: parseKeyGrants(r.grants),
  scheduledSends,
});

/** Each key's view with its count of emails still scheduled. */
async function withSends(rows: (typeof apiKeys.$inferSelect)[]): Promise<ApiKeyView[]> {
  const { keyScheduledSends } = await import("./campaigns.js");
  const sends = await keyScheduledSends(rows.map((r) => r.id));
  return rows.map((r) => toView(r, sends.get(r.id) ?? 0));
}

const RANK = { none: 0, read: 1, edit: 2 } as const;

/**
 * Grants sent by the owner, checked against their roles: every capability one
 * a key can be given, at read or edit, and no higher than the owner's own
 * cell. Refused rather than lowered, so the owner sees what they get.
 */
function ownerGrants(actor: Actor, value: unknown): KeyGrants {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ServiceError("invalid", "Choose the key's permissions.");
  const roles = rolesOf(actor);
  for (const [cap, level] of Object.entries(value as Record<string, unknown>)) {
    if (level === "none") continue;
    if (!(KEY_CAPABILITIES as readonly string[]).includes(cap) || (level !== "read" && level !== "edit")) throw new ServiceError("invalid", "Choose the key's permissions.");
    const c = cap as Capability;
    if (RANK[level] > RANK[ceilingOf(grantOf(roles, c))]) throw new ServiceError("invalid", `Your role doesn't allow ${KEY_CAPABILITY_LABELS[c]} at that level.`);
  }
  const grants = parseKeyGrants(value);
  if (Object.keys(grants).length === 0) throw new ServiceError("invalid", "Give the key at least one permission.");
  return grants;
}

async function audit(actor: Actor, action: Parameters<typeof import("./audit.js").recordAudit>[0]["action"], subjectId: string | null, detail?: Record<string, unknown>) {
  const { recordAudit } = await import("./audit.js");
  await recordAudit({ actor, action, subjectId, detail });
}

// ── The AI access tick ───────────────────────────────────────────────────────

export async function hasAiAccess(memberId: string): Promise<boolean> {
  const [row] = await db.select({ id: aiAccess.memberId }).from(aiAccess).where(eq(aiAccess.memberId, memberId)).limit(1);
  return Boolean(row);
}

/**
 * 🛑 Withdrawing AI access ENDS every key the person holds, so ticking it
 * again never revives an old one (a leaked one included): they make new keys.
 * Called on unticking, and when someone's last staff role goes
 * (`setStaffRoles`).
 */
export async function withdrawAiAccess(tx: DbOrTx, memberId: string): Promise<void> {
  await tx.delete(aiAccess).where(eq(aiAccess.memberId, memberId));
  await tx
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiKeys.memberId, memberId), isNull(apiKeys.revokedAt)));
  // Every key's sends, a key deleted earlier included: erase and merge come
  // through here, and a send still stamped with any of them must not outlive it.
  const all = await tx.select({ id: apiKeys.id, name: apiKeys.name }).from(apiKeys).where(eq(apiKeys.memberId, memberId));
  const { cancelKeySends } = await import("./campaigns.js");
  for (const k of all) await cancelKeySends(tx, k.id, k.name);
}

/**
 * 🛑 A ROLE LOST LOWERS EVERY KEY'S STORED GRANTS to what the roles left
 * allow, so giving the role back later never widens a key without its
 * owner's code. Called whenever someone's roles change (`setStaffRoles`).
 */
export async function trimKeysToRoles(tx: DbOrTx, memberId: string, roles: readonly StaffRole[]): Promise<void> {
  const rows = await tx
    .select({ id: apiKeys.id, grants: apiKeys.grants })
    .from(apiKeys)
    .where(and(eq(apiKeys.memberId, memberId), isNull(apiKeys.revokedAt)));
  for (const r of rows) {
    const prev = parseKeyGrants(r.grants);
    const next = parseKeyGrants(
      Object.fromEntries(
        Object.entries(prev).map(([cap, level]) => {
          const ceiling = ceilingOf(grantOf(roles, cap as Capability));
          return [cap, RANK[level] <= RANK[ceiling] ? level : ceiling];
        }),
      ),
    );
    if (JSON.stringify(next) !== JSON.stringify(prev)) {
      await tx.update(apiKeys).set({ grants: next }).where(eq(apiKeys.id, r.id));
      await forgetHeldAnswers(tx, [r.id]);
    }
  }
  // Emails taken away with the role: what those keys send or have started stops.
  const lost = rows.filter((r) => parseKeyGrants(r.grants).emails === "edit" && ceilingOf(grantOf(roles, "emails")) !== "edit").map((r) => r.id);
  if (lost.length > 0) {
    const { haltKeySends } = await import("./campaigns.js");
    await haltKeySends(tx, lost);
  }
}

/**
 * Superadmin only, and never through a key (`assertSuperadmin`). Staff only:
 * members get no keys yet. Unticking revokes the person's keys
 * (`withdrawAiAccess`).
 */
export async function setAiAccess(actor: Actor, memberId: string, on: boolean): Promise<boolean> {
  assertSuperadmin(actor);
  const [m] = await db.select({ held: heldRoles }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!m) throw new ServiceError("not_found", "Member not found.");
  if (on && rolesFrom(m.held).roles.length === 0) throw new ServiceError("invalid", "Only staff can have AI agent access.");
  if (on) await db.insert(aiAccess).values({ memberId, grantedBy: actor?.id ?? null }).onConflictDoNothing();
  else await withdrawAiAccess(db, memberId);
  await audit(actor, "member.ai_access_changed", memberId, { on });
  return on;
}

// ── The owner's own keys (account page; cookie session only) ─────────────────

/** `ceilings`: the highest level the owner's roles let a key be given, for
 *  each capability they reach at all, in list order. */
export type OwnKeysState = { aiAccess: boolean; twoFactor: boolean; keys: ApiKeyView[]; ceilings: Partial<Record<Capability, AccessLevel>> };

/** The owner's ceiling per capability a key can be given (none left out). */
function ceilingsFor(actor: Actor): Partial<Record<Capability, AccessLevel>> {
  const roles = rolesOf(actor);
  const out: Partial<Record<Capability, AccessLevel>> = {};
  for (const cap of KEY_CAPABILITIES) {
    const c = ceilingOf(grantOf(roles, cap));
    if (c !== "none") out[cap] = c;
  }
  return out;
}

export async function ownKeysState(actor: Actor): Promise<OwnKeysState> {
  if (!actor?.id || rolesOf(actor).length === 0) return { aiAccess: false, twoFactor: false, keys: [], ceilings: {} };
  const [access, twoFactor] = await Promise.all([hasAiAccess(actor.id), isTwoFactorEnabled(actor.id)]);
  const rows = await db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.memberId, actor.id), isNull(apiKeys.revokedAt)))
    .orderBy(desc(apiKeys.createdAt));
  return { aiAccess: access, twoFactor, keys: await withSends(rows), ceilings: ceilingsFor(actor) };
}

export function generateSecret(): string {
  return `${API_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
}

/**
 * Make a key. 🛑 Needs a FRESH two-factor code, checked here: a stolen
 * session alone cannot mint a credential that outlives it. Someone without
 * two-factor is refused with `invalid` and the page sends them to set it up.
 */
export async function createApiKey(actor: Actor, input: { name: unknown; expiresInDays?: unknown; code: unknown; grants?: unknown; ip?: string | null }): Promise<{ key: ApiKeyView; secret: string }> {
  assertNotViaKey(actor);
  if (!actor?.id || rolesOf(actor).length === 0) throw new ServiceError("forbidden", "Only staff can make API keys.");
  if (!(await hasAiAccess(actor.id))) throw new ServiceError("forbidden", "You don't have AI agent access. A superadmin can turn it on.");
  if (!(await isTwoFactorEnabled(actor.id))) throw new ServiceError("invalid", "Set up two-factor authentication first.");
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) throw new ServiceError("invalid", "Give the key a name.");
  if (name.length > 80) throw new ServiceError("invalid", "Keep the name under 80 characters.");
  const days = Number(input.expiresInDays ?? 90);
  if (!API_KEY_EXPIRY_CHOICES.some((c) => c.days === days)) throw new ServiceError("invalid", "Choose when the key expires.");
  // Not sent: the core set, less what the owner's roles don't reach.
  const ceilings = ceilingsFor(actor);
  const grants = input.grants === undefined ? parseKeyGrants(Object.fromEntries(Object.entries(CORE_KEY_GRANTS).filter(([cap]) => cap in ceilings))) : ownerGrants(actor, input.grants);
  if (Object.keys(grants).length === 0) throw new ServiceError("invalid", "Give the key at least one permission.");
  // The owner's daily budget is shared across their keys; this keeps how many
  // can race for it small.
  const [{ n: live }] = (await db
    .select({ n: count() })
    .from(apiKeys)
    .where(and(eq(apiKeys.memberId, actor.id), isNull(apiKeys.revokedAt), or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, sql`now()`))))) as [{ n: number }];
  if (live >= API_KEY_LIMITS.liveKeysPerOwner) throw new ServiceError("invalid", `You already have ${API_KEY_LIMITS.liveKeysPerOwner} keys. Delete one before making another.`);
  await verifyStepUp(actor, typeof input.code === "string" ? input.code : "", { ip: input.ip, purpose: "api_key_create" });
  const secret = generateSecret();
  const [row] = await db
    .insert(apiKeys)
    .values({
      memberId: actor.id,
      name,
      prefix: secret.slice(0, PREFIX_SHOWN),
      secretHash: sha256(secret),
      expiresAt: new Date(Date.now() + days * 86_400_000),
      grants,
    })
    .returning();
  await audit(actor, "api_key.created", actor.id, { key: name, prefix: row!.prefix, expiresAt: row!.expiresAt?.toISOString() ?? null, grants });
  return { key: toView(row!), secret };
}

async function keyRow(id: string) {
  const [row] = await db.select().from(apiKeys).where(eq(apiKeys.id, id)).limit(1);
  return row ?? null;
}

/** The owner deletes their own key: it stops working at once. The row stays
 *  (`revokedAt`) for the audit trail and leaves the list. A superadmin pauses
 *  rather than deletes: the key is the owner's to end. */
export async function deleteApiKey(actor: Actor, keyId: string): Promise<void> {
  assertNotViaKey(actor);
  const row = await keyRow(keyId);
  if (!row || row.revokedAt || row.memberId !== actor?.id) throw new ServiceError("not_found", "Key not found.");
  // Ended and every email it scheduled back to a draft in one transaction,
  // so no pending send outlives its key.
  const { cancelKeySends } = await import("./campaigns.js");
  await db.transaction(async (tx) => {
    await tx.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, keyId));
    await cancelKeySends(tx, keyId, row.name);
  });
  await audit(actor, "api_key.deleted", row.memberId, { key: row.name, prefix: row.prefix });
}

/**
 * Roll a key: a new secret for the same key, shown once, and the old secret
 * stops working at once. The name, the expiry choice (the same length again,
 * from now, so rolling renews it), a pause and the key's own counts all stay, because the row does:
 * rolling cannot reset the key's hourly limits. Owner only, never through a
 * key, and after a FRESH two-factor code, as making one is.
 */
export async function rollApiKey(actor: Actor, keyId: string, input: { code: unknown; ip?: string | null }): Promise<{ key: ApiKeyView; secret: string }> {
  assertNotViaKey(actor);
  const row = await keyRow(keyId);
  if (!row || row.revokedAt || row.memberId !== actor?.id) throw new ServiceError("not_found", "Key not found.");
  if (!(await hasAiAccess(actor.id))) throw new ServiceError("forbidden", "You don't have AI agent access. A superadmin can turn it on.");
  if (!(await isTwoFactorEnabled(actor.id))) throw new ServiceError("invalid", "Set up two-factor authentication first.");
  // An expired key rolled comes back to life, so it counts against the cap.
  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) {
    const [{ n: live }] = (await db
      .select({ n: count() })
      .from(apiKeys)
      .where(and(eq(apiKeys.memberId, actor.id), isNull(apiKeys.revokedAt), or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, sql`now()`))))) as [{ n: number }];
    if (live >= API_KEY_LIMITS.liveKeysPerOwner) throw new ServiceError("invalid", `You already have ${API_KEY_LIMITS.liveKeysPerOwner} keys. Delete one before rolling this one.`);
  }
  await verifyStepUp(actor, typeof input.code === "string" ? input.code : "", { ip: input.ip, purpose: "api_key_roll" });
  // The expiry choice is the gap between made and expires (whole days),
  // capped at the longest; a key from before every key expired takes a year.
  const days = row.expiresAt ? Math.min(API_KEY_LONGEST_DAYS, Math.max(1, Math.round((row.expiresAt.getTime() - row.createdAt.getTime()) / 86_400_000))) : API_KEY_LONGEST_DAYS;
  const now = new Date();
  const secret = generateSecret();
  const [next] = await db
    .update(apiKeys)
    .set({
      prefix: secret.slice(0, PREFIX_SHOWN),
      secretHash: sha256(secret),
      createdAt: now,
      expiresAt: new Date(now.getTime() + days * 86_400_000),
      lastUsedAt: null,
    })
    .where(and(eq(apiKeys.id, keyId), isNull(apiKeys.revokedAt)))
    .returning();
  if (!next) throw new ServiceError("not_found", "Key not found.");
  await audit(actor, "api_key.rolled", row.memberId, { key: row.name, prefix: next.prefix, previousPrefix: row.prefix, expiresAt: next.expiresAt?.toISOString() ?? null });
  return { key: toView(next), secret };
}

/**
 * Change a key's permissions: its owner, signed in, never through a key.
 * 🛑 WIDENING NEEDS A FRESH TWO-FACTOR CODE, as making a key does: a stolen
 * session alone cannot turn a narrow key into a wide one. Narrowing needs no
 * code. Every change is audited with the before and after.
 */
export async function setApiKeyGrants(actor: Actor, keyId: string, input: { grants: unknown; code?: unknown; ip?: string | null }): Promise<ApiKeyView> {
  assertNotViaKey(actor);
  const row = await keyRow(keyId);
  if (!row || row.revokedAt || row.memberId !== actor?.id) throw new ServiceError("not_found", "Key not found.");
  const next = ownerGrants(actor, input.grants);
  const prev = parseKeyGrants(row.grants);
  const widened = widens(prev, next);
  if (widened) {
    if (!(await hasAiAccess(actor.id))) throw new ServiceError("forbidden", "You don't have AI agent access. A superadmin can turn it on.");
    if (!(await isTwoFactorEnabled(actor.id))) throw new ServiceError("invalid", "Set up two-factor authentication first.");
    const code = typeof input.code === "string" ? input.code : "";
    if (!code) throw new ServiceError("invalid", "Enter a two-factor code to give the key more access.");
    await verifyStepUp(actor, code, { ip: input.ip, purpose: "api_key_widen" });
  }
  // 🛑 COMPARE AND SET: only over the grants the decision was made on, so a
  // stale write (an old wide set sent again) cannot undo a narrowing made
  // meanwhile without a code.
  const updated = await swapKeyGrants(keyId, row.grants, next);
  if (!updated) {
    if ((await keyRow(keyId))?.revokedAt === null) throw new ServiceError("invalid", "This key's permissions changed meanwhile. Reload the page and try again.");
    throw new ServiceError("not_found", "Key not found.");
  }
  await audit(actor, "api_key.permissions_changed", row.memberId, { key: row.name, prefix: row.prefix, from: prev, to: next, widened });
  // 🛑 Changed: what its held requests answered was read under the old
  // permissions, and is no longer the key's to read.
  if (JSON.stringify(prev) !== JSON.stringify(next)) await forgetHeldAnswers(db, [keyId]);
  // Emails taken away: what the key sends or has started sending stops.
  if (next.emails !== "edit") {
    const { haltKeySends } = await import("./campaigns.js");
    await haltKeySends(db, [keyId]);
  }
  return toView(updated);
}

/** What these keys' held requests answered goes, once a key may reach less
 *  than when its owner allowed them (`held_requests`). */
async function forgetHeldAnswers(tx: DbOrTx, keyIds: string[]): Promise<void> {
  if (keyIds.length > 0) await tx.update(apiKeyHolds).set({ result: null }).where(and(inArray(apiKeyHolds.keyId, keyIds), sql`${apiKeyHolds.result} is not null`));
}

/** Set a live key's grants to `next` only if they are still `prev`; null
 *  if they changed meanwhile (or the key went). */
export async function swapKeyGrants(keyId: string, prev: unknown, next: KeyGrants): Promise<typeof apiKeys.$inferSelect | null> {
  const [updated] = await db
    .update(apiKeys)
    .set({ grants: next })
    .where(and(eq(apiKeys.id, keyId), isNull(apiKeys.revokedAt), sql`${apiKeys.grants} = ${JSON.stringify(prev)}::jsonb`))
    .returning();
  return updated ?? null;
}

/**
 * Pause these keys for `actor` (stamped as the one who paused them, so only they
 * or another superadmin resume them), stop what they started sending, and write
 * one `api_key.paused` entry each, all in the caller's transaction.
 */
export async function pauseKeys(tx: DbOrTx, actor: Actor, keys: { id: string; memberId: string; name: string; prefix: string }[]): Promise<void> {
  if (keys.length === 0) return;
  const ids = keys.map((k) => k.id);
  await tx.update(apiKeys).set({ pausedAt: new Date(), pausedBy: actor?.id ?? null }).where(inArray(apiKeys.id, ids));
  const { haltKeySends } = await import("./campaigns.js");
  await haltKeySends(tx, ids);
  const { recordAuditIn } = await import("./audit.js");
  for (const k of keys) await recordAuditIn(tx, { actor, action: "api_key.paused", subjectId: k.memberId, detail: { key: k.name, prefix: k.prefix } });
}

/** A person's keys that are in use: not paused, revoked or expired. */
export async function liveKeysOf(tx: DbOrTx, memberId: string) {
  return tx
    .select({ id: apiKeys.id, memberId: apiKeys.memberId, name: apiKeys.name, prefix: apiKeys.prefix })
    .from(apiKeys)
    .where(and(eq(apiKeys.memberId, memberId), isNull(apiKeys.pausedAt), isNull(apiKeys.revokedAt), or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, sql`now()`))));
}

/** Pause or resume one key: its owner, or a superadmin. Never through a key.
 *  🛑 Once a superadmin has paused a key, only a superadmin may pause or resume
 *  it: the owner (or a stolen owner session) can neither lift it nor pause it
 *  again to make the pause their own and then lift that. */
export async function setApiKeyPaused(actor: Actor, keyId: string, paused: boolean): Promise<ApiKeyView> {
  assertNotViaKey(actor);
  const row = await keyRow(keyId);
  const mine = row?.memberId === actor?.id;
  const superadmin = holdsRole(actor, "superadmin");
  if (!row || row.revokedAt || !(mine || superadmin)) throw new ServiceError("not_found", "Key not found.");
  if (!superadmin && row.pausedAt && row.pausedBy !== actor?.id) {
    throw new ServiceError("forbidden", "A superadmin paused this key. Ask them to resume it.");
  }
  // An expired key is rolled or deleted, never paused or resumed.
  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) throw new ServiceError("invalid", "This key has expired. Roll it to renew it.");
  if (paused) {
    await db.transaction((tx) => pauseKeys(tx, actor, [row]));
    return toView((await keyRow(keyId))!);
  }
  const [next] = await db.update(apiKeys).set({ pausedAt: null, pausedBy: null }).where(eq(apiKeys.id, keyId)).returning();
  await audit(actor, "api_key.resumed", row.memberId, { key: row.name, prefix: row.prefix });
  return toView(next!);
}

/** A staff record's keys, for the superadmin's pause switch. */
export async function keysFor(actor: Actor, memberId: string): Promise<ApiKeyView[]> {
  assertSuperadmin(actor);
  const rows = await db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.memberId, memberId), isNull(apiKeys.revokedAt)))
    .orderBy(desc(apiKeys.createdAt));
  return withSends(rows);
}

export async function allKeysPaused(): Promise<boolean> {
  const [row] = await db.select({ at: appSettings.apiKeysPausedAt }).from(appSettings).limit(1);
  return Boolean(row?.at);
}

/** Pause-all: superadmin, never through a key. */
export async function setAllKeysPaused(actor: Actor, paused: boolean): Promise<boolean> {
  assertSuperadmin(actor);
  await db.update(appSettings).set({ apiKeysPausedAt: paused ? new Date() : null });
  if (paused) {
    const { haltKeySends } = await import("./campaigns.js");
    await haltKeySends(db, "all");
  }
  await audit(actor, paused ? "api_key.all_paused" : "api_key.all_resumed", null);
  return paused;
}

// ── Authenticating a bearer request ──────────────────────────────────────────

export type KeyAuth =
  | { ok: true; member: SessionMember; key: { id: string; name: string; memberId: string; grants: KeyGrants } }
  | { ok: false; error: string };

const LAST_USED_EVERY_MS = 60_000;

/**
 * A bearer secret → the member it acts as, or why not. Asked on EVERY request,
 * so revoking, expiry, pausing (one key or all) and unticking AI access all
 * bite on the next call. The owner must still be staff and able to sign in.
 */
export async function authenticateKey(secret: string): Promise<KeyAuth> {
  if (!secret.startsWith(API_KEY_PREFIX)) return { ok: false, error: "Unknown API key." };
  return (await checkedKey(eq(apiKeys.secretHash, sha256(secret)), true)).auth;
}

/** A key's checks by its id, for a link it was given (services/agent-links.ts):
 *  a link dies when its key is revoked, paused, expired or loses its owner. */
export async function checkKeyById(keyId: string): Promise<KeyAuth> {
  return (await checkedKey(eq(apiKeys.id, keyId), false)).auth;
}

/** One key's checks, as every request makes them (`authenticateKey`), found
 *  by `where`, with its secret's hash for its in-flight place. */
async function checkedKey(where: SQL, touch: boolean): Promise<{ auth: KeyAuth; secretHash: string | null }> {
  const [row] = await db
    .select({
      key: apiKeys,
      id: members.id,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
      email: members.email,
      held: heldRoles,
      deletedAt: members.deletedAt,
      filingState: members.filingState,
      access: aiAccess.memberId,
    })
    .from(apiKeys)
    .innerJoin(members, eq(members.id, apiKeys.memberId))
    .leftJoin(aiAccess, eq(aiAccess.memberId, apiKeys.memberId))
    .where(where)
    .limit(1);
  const no = (error: string) => ({ auth: { ok: false as const, error }, secretHash: null });
  if (!row || row.key.revokedAt) return no("Unknown API key.");
  if (row.key.expiresAt && row.key.expiresAt.getTime() <= Date.now()) return no("This API key has expired.");
  if (row.key.pausedAt) return no("This API key is paused.");
  if (await allKeysPaused()) return no("API keys are paused.");
  const roles = rolesFrom(row.held);
  if (!row.access || roles.roles.length === 0 || row.deletedAt || !canSignIn(row)) return no("This API key's owner no longer has AI agent access.");
  // A key with no permissions reaches nothing, so it is refused outright.
  const grants = parseKeyGrants(row.key.grants);
  if (Object.keys(grants).length === 0) return no("This API key has no permissions.");
  if (touch && (!row.key.lastUsedAt || Date.now() - row.key.lastUsedAt.getTime() > LAST_USED_EVERY_MS)) {
    await db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, row.key.id));
  }
  const member: SessionMember = { id: row.id, name: nameOf(row), firstName: row.firstName, lastName: row.lastName, email: row.email, ...roles };
  return { auth: { ok: true, member, key: { id: row.key.id, name: row.key.name, memberId: row.id, grants } }, secretHash: row.key.secretHash };
}
