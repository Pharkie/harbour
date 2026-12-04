import { boolean, index, integer, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";

import { members } from "./members.js";

/**
 * Training institutions / affiliated bodies — a managed list (Settings →
 * Institutions), seeded with the main UK existential trainings. The controlled
 * vocabulary keeps reporting clean (no "Regents" vs "Regent's" drift) so a
 * filter like "current Regent's students" resolves reliably.
 */
export const institutions = pgTable("institutions", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull().unique(),
  position: integer("position").notNull().default(0),
  active: boolean("active").notNull().default(true),
  /** Curated entries are approved; a member's free-text "Other" suggestion lands
   *  unapproved for the admin to review (promote into the picker or merge away). */
  approved: boolean("approved").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * A member's link to an institution, in one of two senses:
 *  - `trained`: where they trained (history);
 *  - `current`: where they're currently affiliated (incl. current students/staff).
 * Multi-value by design (several of each). "Current students at Regent's" is then
 * just current-affiliation = Regent's AND tier = Student — no extra field needed.
 */
export const memberAffiliations = pgTable(
  "member_affiliations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    institutionId: uuid("institution_id")
      .notNull()
      // restrict (not cascade): a linked institution can't be deleted — the DB
      // enforces "deactivate, don't delete" so affiliation history can't be lost.
      .references(() => institutions.id, { onDelete: "restrict" }),
    kind: text("kind").notNull(), // 'trained' | 'current'
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("member_affiliations_member_institution_kind_unique").on(t.memberId, t.institutionId, t.kind),
    // The composite unique can't serve institutionId-only filters (listInstitutions
    // join, deleteInstitution). Add a plain index on it.
    index("member_affiliations_institution_idx").on(t.institutionId),
  ],
);
