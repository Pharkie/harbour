import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Fixed-window rate-limit counters (see services/rate-limit.ts). One row per
 * key (e.g. "login:192.0.2.1:user@example.org"); the window resets in-place when the
 * next hit arrives after it expired. The daily housekeeping deletes rows whose
 * window is long over (`pruneExpiredLimits`), since per-IP keys add one row
 * per visitor.
 */
export const rateLimits = pgTable("rate_limits", {
  key: text("key").primaryKey(),
  count: integer("count").notNull().default(0),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull().defaultNow(),
});
