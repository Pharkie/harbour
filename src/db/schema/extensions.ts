import { boolean, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { members } from "./members.js";

/**
 * Extensions (add-ons) — see docs/extensions.md.
 *
 * Config is split on purpose: CREDENTIALS go in `secrets`, encrypted (or come from
 * the box env), so a dump of this table yields none; the enabled flag and
 * non-secret settings sit in clear because they're office decisions changed from
 * the admin.
 *
 * An extension is LIVE only when `enabled` AND its required credentials are
 * present — two distinct failures, so the admin can say which one is wrong.
 */
export const extensionSettings = pgTable("extension_settings", {
  /** The registry key from lib/extensions.ts (e.g. "mailchimp"). */
  key: text("key").primaryKey(),
  enabled: boolean("enabled").notNull().default(false),
  /** Non-secret per-extension settings (audience id…), in clear. Never a
   *  credential: those go in `secrets`. */
  settings: jsonb("settings").$type<Record<string, string>>().notNull().default({}),
  /** CREDENTIALS, encrypted at rest (0134) — "enc:v1:" AES-256-GCM, the same box
   *  that holds TOTP secrets. Keyed by the catalogue's secret name. Never leaves
   *  the server: the admin is told only whether each one is set, and where. */
  secrets: jsonb("secrets").$type<Record<string, string>>().notNull().default({}),
  /** Last successful sync + last failure, so the admin shows honest status instead
   *  of errors only reaching the logs. */
  lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
  lastError: text("last_error"),
  /** The bulk archive a sync stopped at, for one audience, and whether a
   *  superadmin has confirmed it. `agreed`: confirmed earlier and not archived
   *  yet, while `emails` asks about more (Mailchimp only). */
  heldArchive: jsonb("held_archive").$type<{ at: string; audienceId?: string; emails: string[]; confirmed: boolean; agreed?: string[] }>(),
  updatedBy: uuid("updated_by").references(() => members.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
