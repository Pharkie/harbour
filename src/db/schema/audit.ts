import { sql } from "drizzle-orm";
import { index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { members } from "./members.js";

/**
 * Staff-action audit trail — see migration 0104 for the reasoning.
 *
 * WRITES and EXPORTS only. Reads aren't recorded: an admin opening a member record
 * is ordinary work, and logging it would bury the signal in noise while creating a
 * far larger pile of personal data to justify retaining.
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Nulls if the staff member is later erased — but `actorLabel` survives, so the
     *  entry still says who did it. An audit trail that erases itself when someone
     *  leaves isn't one. */
    actorId: uuid("actor_id").references(() => members.id, { onDelete: "set null" }),
    actorLabel: text("actor_label").notNull(),
    /** A verb: 'member.tier_changed', 'member.role_changed', 'export.people'. */
    action: text("action").notNull(),
    /** The member affected, where there is one. Null for collection-wide actions. */
    subjectId: uuid("subject_id").references(() => members.id, { onDelete: "set null" }),
    subjectLabel: text("subject_label"),
    /** Enough to be intelligible a year later without joining anything. */
    detail: jsonb("detail").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("audit_log_held_notice_idx").on(sql`(${t.detail}->>'heldPaymentNoticeKey')`, t.createdAt, t.id)
      .where(sql`(${t.detail}->>'heldPaymentNoticeKey') IS NOT NULL`),
    index("audit_log_subject_idx").on(t.subjectId, t.createdAt),
    index("audit_log_recent_idx").on(t.createdAt),
    index("audit_log_actor_idx").on(t.actorId, t.createdAt),
  ],
);
