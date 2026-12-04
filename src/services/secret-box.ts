import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import { env } from "../lib/env.js";

// Encrypting a secret at rest, so a database leak alone is not a credential leak.
//
// AES-256-GCM, a 32-byte key from the box env, and an "enc:v1:" prefix so a read
// handles both encrypted and pre-key plaintext values. Shared by 2FA's TOTP
// secrets and extension credentials (a Mailchimp or Zoom key set in Settings →
// Add-ons), so there is one copy of the cipher.
//
// 🛑 The FORMAT must not change: existing 2FA rows must keep decrypting.

const ENC_PREFIX = "enc:v1:";

/** Parse a 32-byte key from 64-hex or base64. Throws if set but malformed —
 *  someone who meant to encrypt and mistyped must not silently get plaintext. */
export function parseKey(raw: string | undefined, label: string): Buffer | null {
  if (!raw) return null;
  const buf = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (buf.length !== 32) {
    throw new Error(`${label} is set but not 32 bytes (need 64 hex chars, e.g. \`openssl rand -hex 32\`). Refusing to start.`);
  }
  return buf;
}

export function encryptWith(key: Buffer | null, plain: string): string {
  if (!key) return plain;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ENC_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64");
}

export function decryptWith(key: Buffer | null, stored: string, label: string): string {
  if (!stored.startsWith(ENC_PREFIX)) return stored; // plaintext (dev / pre-key)
  if (!key) throw new Error(`${label} is not set but a stored secret is encrypted.`);
  const raw = Buffer.from(stored.slice(ENC_PREFIX.length), "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

export const isEncrypted = (stored: string): boolean => stored.startsWith(ENC_PREFIX);

// ── The key extension credentials are stored under ────────────────────────────
//
// A DEDICATED key if one is set, otherwise TWO_FACTOR_KEY, which is already set
// on the box, so the office can add an add-on in the admin without a hosting
// change.
//
// Both keys sit in the same env, read by the same process, protecting rows in the
// same database, so separating them buys little against a realistic attacker.
// Set EXTENSION_SECRETS_KEY if you would rather they were separate anyway;
// nothing else changes.
const EXTENSION_KEY: Buffer | null = parseKey(env("EXTENSION_SECRETS_KEY"), "EXTENSION_SECRETS_KEY") ?? parseKey(env("TWO_FACTOR_KEY"), "TWO_FACTOR_KEY");

/** Is there a key to encrypt extension credentials with? Storing an API key in
 *  plaintext is a downgrade the office cannot see, so the save path REFUSES
 *  rather than doing it quietly, unlike 2FA, which keeps its plaintext dev
 *  mode. */
export const canStoreSecrets = (): boolean => EXTENSION_KEY !== null;

export const encryptExtensionSecret = (plain: string): string => encryptWith(EXTENSION_KEY, plain);
export const decryptExtensionSecret = (stored: string): string => decryptWith(EXTENSION_KEY, stored, "EXTENSION_SECRETS_KEY / TWO_FACTOR_KEY");
