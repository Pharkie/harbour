import { pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { members } from "./members.js";

/**
 * OIDC provider state (services/oidc.ts): Harbour as the sign-in authority for
 * satellite tools (first client: the Outline knowledge base). Ids are SHA-256
 * hashes of the code/token, never the value itself — mirroring sessions.
 */
export const oauthCodes = pgTable("oauth_codes", {
  id: text("id").primaryKey(),
  memberId: uuid("member_id")
    .notNull()
    .references(() => members.id, { onDelete: "cascade" }),
  clientId: text("client_id").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  nonce: text("nonce"),
  codeChallenge: text("code_challenge"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const oauthTokens = pgTable("oauth_tokens", {
  id: text("id").primaryKey(),
  memberId: uuid("member_id")
    .notNull()
    .references(() => members.id, { onDelete: "cascade" }),
  clientId: text("client_id").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
