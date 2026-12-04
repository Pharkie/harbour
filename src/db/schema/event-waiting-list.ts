import { index, pgTable, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { events } from "./events.js";
import { members } from "./members.js";

/**
 * People waiting for a place at a full event. The rules live in
 * services/event-waiting-list.ts.
 *
 * Every row is a PERSON: a guest who joins becomes a contact, as a guest booking
 * does, so erasure (the cascade) and the subject-access export both reach it
 * through `member_id` alone.
 */
export const eventWaitingList = pgTable(
  "event_waiting_list",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    eventId: uuid("event_id")
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    /** When they joined: the order the list is worked in. */
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** When they were emailed that a place had come up. Null: not yet. */
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("event_waiting_list_event_member_idx").on(t.eventId, t.memberId), index("event_waiting_list_member_idx").on(t.memberId)],
);
