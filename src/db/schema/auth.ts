import { sql } from "drizzle-orm";
import { bigint, index, pgEnum, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { members } from "./members.js";

/**
 * Auth tables kept library-agnostic (D3): a member has one session row per
 * active session and one credential row per sign-in method.
 */

export const sessions = pgTable("sessions", {
  /** Opaque session id (set by the auth library), not a UUID default. */
  id: text("id").primaryKey(),
  memberId: uuid("member_id")
    .notNull()
    .references(() => members.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/**
 * Forgot-password reset tokens. Like sessions, only the SHA-256 hash of the
 * token is stored (the `id`), so a DB leak can't be used to reset passwords.
 * Single-use (usedAt) and short-lived (expiresAt).
 */
export const passwordResetTokens = pgTable("password_reset_tokens", {
  id: text("id").primaryKey(),
  memberId: uuid("member_id")
    .notNull()
    .references(() => members.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  /**
   * What the token is for, which is what decides how long it lives:
   * `reset` an hour, `set-password` seven days, `welcome` ninety. See
   * `TOKEN_TTL_BY_PURPOSE` in lib/reset-links.ts.
   */
  purpose: text("purpose").notNull().default("reset"),
  /** Where a link that proves an address was emailed (`linkStillForAddress`). */
  sentTo: text("sent_to"),
});

/**
 * A member's new sign-in email, waiting to be confirmed (services/email-change.ts).
 * The link goes to `newEmail`, and opening it while signed in as the member is
 * what changes `members.email`; until then the old address keeps working. Only
 * the token's SHA-256 is stored (`id`), single-use (`usedAt`), one live row per
 * member.
 *
 * 🛑 Its own table, not a purpose on `password_reset_tokens`: code that reads
 * that table without asking the purpose would honour one as a password link.
 */
export const emailChangeRequests = pgTable(
  "email_change_requests",
  {
    id: text("id").primaryKey(),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    newEmail: text("new_email").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("email_change_requests_member_idx").on(t.memberId)],
);

export const authCredentialType = pgEnum("auth_credential_type", ["password", "oauth"]);

export const authCredentials = pgTable(
  "auth_credentials",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    type: authCredentialType("type").notNull(),
    /** Set when type = 'password'. */
    hashedPassword: text("hashed_password"),
    // EXPAND-CONTRACT: the table still has `provider` and `provider_user_id`
    // (text, for an OAuth sign-in that was never built) and the unique index
    // `auth_credentials_provider_user_unique` over the pair. Nothing reads or
    // writes them, so they are not declared here. A migration drops the index
    // and both columns in any release after the one that stopped declaring
    // them, when no version a rollback can land on declares them
    // (docs/backlog.md).
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("auth_credentials_one_password_per_member").on(t.memberId).where(sql`${t.type} = 'password'`)],
);

// ── Two-factor authentication (TOTP) ─────────────────────────────────────────

/**
 * A member's TOTP enrolment. One row per member (unique). `secret` is the base32
 * TOTP secret, stored reversibly (it must be, to verify codes) and encrypted at
 * rest when TWO_FACTOR_KEY is set (services/secret-box.ts). `confirmedAt` null =
 * enrolment started but no code proven yet; non-null = 2FA is ACTIVE. Disabling
 * deletes the row.
 */
export const memberTwoFactor = pgTable("member_two_factor", {
  memberId: uuid("member_id")
    .primaryKey()
    .references(() => members.id, { onDelete: "cascade" }),
  secret: text("secret").notNull(),
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  /** The last authenticator time step a step-up code was accepted at
   *  (services/two-factor.ts `verifyStepUp`): each step is accepted once. */
  lastStepUp: bigint("last_step_up", { mode: "number" }),
});

/**
 * One-time backup codes for lost-device recovery. Only the SHA-256 hash is stored
 * (like reset tokens), single-use (`usedAt`). A fresh set is minted on enrolment
 * and on regenerate (which deletes the prior set).
 */
export const twoFactorBackupCodes = pgTable("two_factor_backup_codes", {
  id: uuid("id").primaryKey().defaultRandom(),
  memberId: uuid("member_id")
    .notNull()
    .references(() => members.id, { onDelete: "cascade" }),
  codeHash: text("code_hash").notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Short-lived "password passed, awaiting the 2FA code" state, so the second step
 * is a separate request without re-sending the password. Only the SHA-256 hash of
 * the challenge token is stored (the `id`); single-use, ~10 min.
 */
export const loginChallenges = pgTable("login_challenges", {
  id: text("id").primaryKey(),
  memberId: uuid("member_id")
    .notNull()
    .references(() => members.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
