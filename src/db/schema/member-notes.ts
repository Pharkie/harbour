import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { members } from "./members.js";

/**
 * Internal staff notes on a member record — a running thread, visible to staff
 * only (distinct from member communications, which are things we sent them).
 */
export const memberNotes = pgTable("member_notes", {
  id: uuid("id").primaryKey().defaultRandom(),
  memberId: uuid("member_id")
    .notNull()
    .references(() => members.id, { onDelete: "cascade" }),
  author: text("author"), // staff member who wrote it (stubbed until full attribution)
  body: text("body").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("member_notes_member_idx").on(t.memberId)]);
