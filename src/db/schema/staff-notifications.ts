import { sql } from "drizzle-orm";
import { check, integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

import type { NotificationItem, NotificationRole, NotificationState } from "../../lib/notifications.js";

/** Workflow state for real alerts. Payment IDs refer to their committed audit
 * notice; the duplicates row tracks the aggregate of all current groups. */
export const staffNotifications = pgTable("staff_notifications", {
  id: text("id").primaryKey(),
  role: text("role").$type<NotificationRole>().notNull(),
  state: text("state").$type<NotificationState>().notNull(),
  count: integer("count"),
  refundState: text("refund_state").$type<"executing" | "pending" | "failed" | "confirmed">(),
  version: integer("version").notNull().default(0),
  history: jsonb("history").$type<NotificationItem["history"]>().notNull().default([]),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("staff_notifications_role_check", sql`${t.role} IN ('membership', 'treasurer')`),
  check("staff_notifications_state_check", sql`${t.state} IN ('attention', 'underway', 'resolved')`),
  check("staff_notifications_count_check", sql`${t.count} >= 0`),
  check("staff_notifications_refund_state_check", sql`${t.refundState} IN ('executing', 'pending', 'failed', 'confirmed')`),
]);
