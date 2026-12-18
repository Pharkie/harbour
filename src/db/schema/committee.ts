import { boolean, date, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { members } from "./members.js";

/**
 * The Society's committee, admin-managed. A *position* is a role (Chair,
 * Treasurer, …) in one of two groups, with an optional role mailbox. An
 * *appointment* fills a position with a person record (→ headshot +
 * Find-a-therapist link on the public page). A position can have zero, one or
 * several appointments.
 *
 * A linked member's headshot shows on the public page (and is public, see
 * services/members-photo.ts getMemberPhoto) only when they have switched "Show my
 * photo on the committee page" on (`members.show_committee_photo`); the profile
 * link only appears when they're listed in the directory.
 */
export const committeePositions = pgTable("committee_positions", {
  id: uuid("id").primaryKey().defaultRandom(),
  title: text("title").notNull(),
  grouping: text("grouping").notNull().default("exec"), // exec | subcommittee
  mailbox: text("mailbox"), // role email, e.g. chair@<the org domain>
  position: integer("position").notNull().default(0),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const committeeAppointments = pgTable("committee_appointments", {
  id: uuid("id").primaryKey().defaultRandom(),
  positionId: uuid("position_id")
    .notNull()
    .references(() => committeePositions.id, { onDelete: "cascade" }),
  /** The person holding the post; the service refuses an appointment without
   *  one. Nullable because erasing that person keeps the appointment, unlinked
   *  (services/member-links.ts), and the organisation’s content seed can
   *  insert appointments for the development seed to link. */
  memberId: uuid("member_id").references(() => members.id, { onDelete: "set null" }),
  /** Shown when no member is linked (or as a hand-entered override of a linked
   *  member's name — e.g. an honorific the record doesn't carry). */
  displayName: text("display_name"),
  /** Optional term the holder serves — shown on the public page ("2023–2026"). */
  termStart: date("term_start"),
  termEnd: date("term_end"),
  position: integer("position").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("committee_appointments_position_idx").on(t.positionId), index("committee_appointments_member_idx").on(t.memberId)]);
