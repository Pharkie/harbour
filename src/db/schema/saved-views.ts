import { boolean, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import type { StoredPeopleFilter } from "../../lib/people-filter.js";
import { members } from "./members.js";

/**
 * Persisted "saved views" for the People list, reused as email audiences.
 * Three scopes:
 *   - system: built-in, shipped (e.g. "Active members"); not user-editable.
 *   - shared: created by staff, visible to all staff.
 *   - personal: created by one staff member, visible only to them (owner_id).
 * services/campaigns.ts evaluates the filter into a member audience.
 */
/**
 * 🛑 A KEY HERE IS A PROMISE TO EVERY CONSUMER OF THIS TYPE. The type and the
 * one shared predicate live together in lib/people-filter.ts: add a dimension
 * there (field and matcher clause in the same change) and both the People list
 * and the email audiences follow. A stored key the predicate does not know
 * makes the view unofferable rather than widening the audience.
 */
export type { StoredPeopleFilter as SavedViewFilter } from "../../lib/people-filter.js";

export const savedViews = pgTable("saved_views", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  scope: text("scope").notNull().default("personal"), // system | shared | personal
  ownerId: uuid("owner_id").references(() => members.id, { onDelete: "cascade" }),
  filter: jsonb("filter").$type<StoredPeopleFilter>().notNull(),
  position: integer("position").notNull().default(0),
  /** The typed search reads town, postcode and practice as well as name and
   *  email: true when the saver's role reads them (`searchText`), so the
   *  audience is the list the saver saw. */
  searchReadsPlace: boolean("search_reads_place").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
