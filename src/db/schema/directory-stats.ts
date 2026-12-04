import { date, index, integer, pgTable, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { members } from "./members.js";

/**
 * Per-member directory listing usage, one row per (member, day).
 *
 * Aggregate only — see docs/directory-stats.md. A qualifying view or click is
 * one UPSERT increment on a day counter; there is no per-visit row, no
 * session, no address and no hash anywhere in this table. The count is the
 * product; the visitor is not.
 *
 * Columns rather than kind-rows, so every rollup is a plain `sum()` with no
 * pivoting — the same shape `article_usage_daily` settled on.
 */
export const memberListingUsageDaily = pgTable(
  "member_listing_usage_daily",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** 🛑 `set null`, not cascade. An erased member's counts survive as an
     *  anonymous number, so society-wide totals in Reports don't change
     *  retrospectively every time someone is erased — the same decision
     *  `directory_enquiries` and event attendance make ("counted, not
     *  identified"). Ranked tables inner-join `members`, so an erased person
     *  contributes to the totals and can never be named in a row. */
    memberId: uuid("member_id").references(() => members.id, { onDelete: "set null" }),
    day: date("day").notNull(),
    /** `/find-a-therapist/<slug>` opened by somebody other than the member themselves. */
    profileViews: integer("profile_views").notNull().default(0),
    /** A website link on the listing was clicked (beacon — needs JavaScript). */
    websiteClicks: integer("website_clicks").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // The ON CONFLICT target. A unique index, not a composite PK, because
    // member_id must be nullable for the `set null` above; Postgres treats NULLs
    // as distinct here, which is what lets several erased members share a day.
    uniqueIndex("member_listing_usage_daily_member_day_idx").on(t.memberId, t.day),
    index("member_listing_usage_daily_day_idx").on(t.day),
  ],
);
