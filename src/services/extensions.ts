import { eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { extensionSettings } from "../db/schema/index.js";
import { env } from "../lib/env.js";
import { EXTENSIONS, extensionDef, isExtensionLive, missingCredentialNames, type ExtensionCredentialCheck, type ExtensionStatus, type HeldArchive } from "../lib/extensions.js";
import { recordAudit } from "./audit.js";
import { assertSuperadmin, ServiceError, type Actor } from "./authz.js";
import { canStoreSecrets, decryptExtensionSecret, encryptExtensionSecret } from "./secret-box.js";

// Extensions (add-ons) — see docs/extensions.md. This is the framework: the
// enabled flag, the non-secret settings, and an honest status. Each extension's
// actual work lives in its own service (services/mailchimp.ts …), which gates
// itself on `extensionLive(key)`.
//
// Gated to superadmin: turning an integration on starts pushing member data to an
// outside company, which isn't an everyday staff action.

/**
 * Where each of an extension's credentials is coming from, and which are absent.
 *
 * TWO SOURCES, in this order: what the office saved in Settings → Add-ons, then
 * the box env. The admin wins deliberately — the point of storing them here is
 * that a key can be rotated without a deploy, and env-first would silently ignore
 * a newly pasted key while the stale one sat in the environment.
 *
 * Names only, never values: a credential must not leave the box, and this result
 * is serialised to the browser.
 */
async function credentialSources(key: string): Promise<{ sources: Record<string, "admin" | "server">; missing: string[] }> {
  const def = extensionDef(key);
  if (!def) return { sources: {}, missing: [] };
  let stored: Record<string, string> = {};
  try {
    stored = (await rowFor(key))?.secrets ?? {};
  } catch {
    stored = {}; // see extensionSecrets — the environment still answers
  }
  const sources: Record<string, "admin" | "server"> = {};
  const missing: string[] = [];
  for (const f of def.secretFields) {
    if (stored[f.key]) sources[f.key] = "admin";
    else if (env(f.key)) sources[f.key] = "server";
    else if (!f.optional) missing.push(f.key);
  }
  return { sources, missing };
}

/**
 * ONE credential, decrypted, for the service that needs it. Admin first, env
 * second — see credentialSources. Null when neither has it.
 *
 * This is the only way a credential should be read: reading `env()` directly
 * makes anything set in the admin invisible, and the add-on page a display that
 * lies.
 */
export async function extensionSecrets(key: string): Promise<Record<string, string>> {
  const def = extensionDef(key);
  if (!def) return {};
  let stored: Record<string, string> = {};
  try {
    stored = (await rowFor(key))?.secrets ?? {};
  } catch {
    // A credential lookup must not throw into a booking. If the database is
    // unreachable, degrade to the environment — the same posture these clients
    // already take with the outside service ("a Zoom hiccup must never fail a
    // booking"). It also keeps the dormant path free of a database in unit tests.
    return Object.fromEntries(def.secretFields.map((f) => [f.key, env(f.key)]).filter(([, v]) => v) as [string, string][]);
  }
  const out: Record<string, string> = {};
  for (const f of def.secretFields) {
    const raw = stored[f.key];
    if (raw) {
      try {
        out[f.key] = decryptExtensionSecret(raw);
        continue;
      } catch {
        // Undecryptable = the key changed or is gone. Fall through to env rather
        // than throwing, so a lost key degrades to "not configured" instead of
        // taking every caller down.
        console.warn(`[extensions] ${key}.${f.key} is stored but could not be decrypted — falling back to the environment.`);
      }
    }
    const fromEnv = env(f.key);
    if (fromEnv) out[f.key] = fromEnv;
  }
  return out;
}

/** ONE credential, for a caller that needs a single value. */
export async function extensionSecret(key: string, name: string): Promise<string | null> {
  return (await extensionSecrets(key))[name] ?? null;
}

/**
 * What one extension can do beyond the generic framework.
 *
 * Loaded through a DYNAMIC import, deliberately: zoom.ts imports this module for
 * its credentials, so a top-level import back would close the cycle. An extension
 * without an entry here just skips both steps.
 */
type ExtensionHooks = {
  /** Ask the outside service whether the credentials work, before we claim to be
   *  connected to it. */
  verify?: () => Promise<ExtensionCredentialCheck>;
  /** Throw away anything minted from the old credentials. */
  forgetCachedAuth?: () => void;
};

const HOOKS: Record<string, () => Promise<ExtensionHooks>> = {
  zoom: async () => {
    const z = await import("./zoom.js");
    return { verify: z.verifyZoomCredentials, forgetCachedAuth: z.resetZoomToken };
  },
};

const hooksFor = async (key: string): Promise<ExtensionHooks> => (HOOKS[key] ? await HOOKS[key]!() : {});

/** The stored row for an extension, or the defaults when it's never been touched. */
async function rowFor(key: string) {
  const [row] = await db.select().from(extensionSettings).where(eq(extensionSettings.key, key)).limit(1);
  return row ?? null;
}

/** Status of one extension, without the authz gate — for internal callers. */
export async function extensionStatus(key: string): Promise<ExtensionStatus | null> {
  const def = extensionDef(key);
  if (!def) return null;
  const row = await rowFor(key);
  const { sources, missing } = await credentialSources(key);
  return {
    key,
    enabled: row?.enabled ?? false,
    configured: missing.length === 0,
    missingEnv: missing,
    secretSources: sources,
    canStoreSecrets: canStoreSecrets(),
    // Declared keys only: this goes to the browser.
    settings: Object.fromEntries(def.settings.flatMap((f) => (row?.settings[f.key] ? [[f.key, row.settings[f.key]!]] : []))),
    lastSyncAt: row?.lastSyncAt ? row.lastSyncAt.toISOString() : null,
    lastError: row?.lastError ?? null,
  };
}

/**
 * The gate every extension service calls before doing anything: switched on by the
 * office AND configured on the server. Both must hold — an extension that's on but
 * missing its key must do nothing rather than half-work.
 */
export async function extensionLive(key: string): Promise<boolean> {
  const s = await extensionStatus(key);
  return s ? isExtensionLive(s) : false;
}

/** One extension's non-secret settings (audience id etc). Empty when unset. */
export async function extensionConfig(key: string): Promise<Record<string, string>> {
  return (await rowFor(key))?.settings ?? {};
}

/** Record the outcome of a sync, so the admin can show it rather than the failure
 *  living only in the logs. */
export async function recordExtensionSync(key: string, result: { ok: true } | { ok: false; error: string }): Promise<void> {
  const patch = result.ok ? { lastSyncAt: new Date(), lastError: null } : { lastError: result.error.slice(0, 500) };
  await db
    .insert(extensionSettings)
    .values({ key, ...patch })
    .onConflictDoUpdate({ target: extensionSettings.key, set: patch });
}

// ── Admin surface ────────────────────────────────────────────────────────────

export type ExtensionView = ExtensionStatus & {
  name: string;
  summary: string;
  detail: string;
  secretFields: { key: string; label: string; hint?: string; placeholder?: string }[];
  settingsSchema: { key: string; label: string; hint?: string; placeholder?: string }[];
  docs: string;
  /** Mailchimp: a bulk archive waiting for a superadmin. */
  heldArchive?: HeldArchive | null;
};

/** Every extension with its live status, for the admin list. Superadmin. */
export async function listExtensions(actor: Actor): Promise<ExtensionView[]> {
  assertSuperadmin(actor);
  const out: ExtensionView[] = [];
  for (const def of EXTENSIONS) {
    const status = await extensionStatus(def.key);
    if (!status) continue;
    out.push({
      ...status,
      name: def.name,
      summary: def.summary,
      detail: def.detail,
      secretFields: def.secretFields,
      settingsSchema: def.settings,
      docs: def.docs,
      // Imported here: mailchimp-sync imports this module.
      ...(def.key === "mailchimp" && status.enabled ? { heldArchive: await (await import("./mailchimp-sync.js")).heldArchive() } : {}),
    });
  }
  return out;
}

/**
 * Turn an extension on or off.
 *
 * Switching ON has to clear two bars, and they fail differently:
 *
 *  1. every credential PRESENT — an extension that can't work shouldn't be able to
 *     look enabled, which is how you end up believing members are syncing when
 *     nothing is;
 *  2. the outside service ACCEPTING them, where the extension offers a check.
 *     Present and correct are not the same thing, and without this a typo in a
 *     client secret is discovered when an event is published and quietly gets no
 *     meeting — a failure that surfaces far from its cause, to someone who can't
 *     fix it. The check runs here because this is the moment a person is watching.
 *
 * Only an outright rejection stops it: an outage or a timeout is not evidence
 * about the credentials, and must not be able to hold the add-on off.
 */
export async function setExtensionEnabled(actor: Actor, key: string, enabled: boolean): Promise<ExtensionStatus> {
  assertSuperadmin(actor);
  const def = extensionDef(key);
  if (!def) throw new ServiceError("not_found", "Unknown extension");
  // Already in that state — nothing happened, so nothing is recorded, and no
  // credential check is run either. Callers DO set the flag to what it already
  // is: arranging a known starting state is how the e2e specs stop depending on
  // whatever the last run left behind, and each of those would otherwise write
  // "turned off" into the Society's audit trail on every run.
  // `?? false` because NO ROW means off — that is the column's default, so a
  // never-touched add-on must not read as "changing" when switched off.
  if (((await rowFor(key))?.enabled ?? false) === enabled) return (await extensionStatus(key))!;
  if (enabled) {
    const { missing } = await credentialSources(key);
    if (missing.length) {
      throw new ServiceError("invalid", `${missingCredentialNames(key, missing, canStoreSecrets())} must be set before ${def.name} can be turned on.`);
    }
    const check = await (await hooksFor(key)).verify?.();
    if (check && !check.ok && check.rejected) throw new ServiceError("invalid", check.detail);
  }
  await db
    .insert(extensionSettings)
    .values({ key, enabled, updatedBy: actor?.id ?? null, updatedAt: new Date() })
    // Off drops a stopped bulk archive, and any yes given to it.
    .onConflictDoUpdate({ target: extensionSettings.key, set: { enabled, updatedBy: actor?.id ?? null, updatedAt: new Date(), ...(enabled ? {} : { heldArchive: null }) } });
  await recordAudit({
    actor,
    action: enabled ? "extension.turned_on" : "extension.turned_off",
    // No subjectId: it is a FOREIGN KEY TO MEMBERS and an add-on is not a member.
    // Putting the key there silently voids the whole entry (see recordAudit).
    subjectLabel: def.name,
    detail: { extension: key },
  });
  return (await extensionStatus(key))!;
}

/**
 * Save an extension's CREDENTIALS, encrypted.
 *
 * Rules, in order of how much they matter:
 *  - superadmin only, like everything else here;
 *  - REFUSED outright when the box has no encryption key. Writing an API key to
 *    the database in plaintext is a downgrade the office cannot see, so this
 *    fails loudly (2FA's plaintext dev mode is separate);
 *  - a blank value CLEARS that credential, falling back to the env var if there
 *    is one — which is how you undo a paste without hunting for the old value;
 *  - a field the catalogue doesn't declare is ignored, so nothing can be
 *    smuggled into the row;
 *  - nothing is ever returned but the status, which carries names and sources
 *    and never values;
 *  - the change is AUDITED by name — which credentials were set, which cleared,
 *    never what they are.
 */
export async function setExtensionSecrets(actor: Actor, key: string, incoming: Record<string, unknown>): Promise<ExtensionStatus> {
  assertSuperadmin(actor);
  const def = extensionDef(key);
  if (!def) throw new ServiceError("not_found", "Unknown extension");
  if (!canStoreSecrets()) {
    throw new ServiceError("invalid", "This server has no encryption key set, so credentials can't be stored here yet. Set EXTENSION_SECRETS_KEY (or TWO_FACTOR_KEY) on the server first.");
  }
  const row = await rowFor(key);
  const next = { ...(row?.secrets ?? {}) };
  const set: string[] = [];
  const cleared: string[] = [];
  for (const f of def.secretFields) {
    if (!(f.key in incoming)) continue;
    const v = String(incoming[f.key] ?? "").trim();
    if (v) {
      next[f.key] = encryptExtensionSecret(v.slice(0, 2000));
      set.push(f.key);
    } else if (f.key in next) {
      delete next[f.key];
      cleared.push(f.key);
    }
  }
  // Nothing actually changed — don't bump updatedAt, and don't write an audit
  // entry saying credentials changed when they didn't. The Clear button submits
  // every field blank, so this is the ordinary path for "clear" on an add-on
  // whose credentials only ever came from the environment.
  if (!set.length && !cleared.length) return (await extensionStatus(key))!;
  await db
    .insert(extensionSettings)
    .values({ key, secrets: next, updatedBy: actor?.id ?? null, updatedAt: new Date() })
    .onConflictDoUpdate({ target: extensionSettings.key, set: { secrets: next, updatedBy: actor?.id ?? null, updatedAt: new Date() } });
  // Anything minted from the old credentials is now wrong — see resetZoomToken.
  (await hooksFor(key)).forgetCachedAuth?.();
  await recordAudit({
    actor,
    action: "extension.credentials_changed",
    // Not subjectId — that column is a foreign key to members (see recordAudit).
    subjectLabel: def.name,
    // NAMES ONLY. `set` and `cleared` hold catalogue keys like ZOOM_CLIENT_SECRET.
    detail: { extension: key, set, cleared },
  });
  return (await extensionStatus(key))!;
}

/** Save an extension's non-secret settings. Only keys the registry declares are
 *  stored, so a stray field can't be smuggled into the row. */
export async function setExtensionSettings(actor: Actor, key: string, incoming: Record<string, unknown>): Promise<ExtensionStatus> {
  assertSuperadmin(actor);
  const def = extensionDef(key);
  if (!def) throw new ServiceError("not_found", "Unknown extension");
  const current = await extensionConfig(key);
  const next: Record<string, string> = { ...current };
  for (const field of def.settings) {
    if (!(field.key in incoming)) continue;
    const v = String(incoming[field.key] ?? "").trim();
    if (v) next[field.key] = v.slice(0, 500);
    else delete next[field.key];
  }
  await db
    .insert(extensionSettings)
    .values({ key, settings: next, updatedBy: actor?.id ?? null, updatedAt: new Date() })
    // A stopped bulk archive belongs to the audience it was listed from.
    .onConflictDoUpdate({ target: extensionSettings.key, set: { settings: next, updatedBy: actor?.id ?? null, updatedAt: new Date(), ...(next.audienceId === current.audienceId ? {} : { heldArchive: null }) } });
  return (await extensionStatus(key))!;
}
