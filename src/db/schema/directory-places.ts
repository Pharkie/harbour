import { boolean, index, integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Find a Therapist's stored place answers — see the migration
 * `20261104T234800_directory_places.sql` and services/directory-places.ts.
 * Public place facts keyed by the normalised place words; never a person.
 */
export const directoryPlaces = pgTable(
  "directory_places",
  {
    /** The place words, normalised (lib/directory-search.ts, `placeKey`). */
    key: text("key").primaryKey(),
    /** Every place the lookup answered with (`PlaceCandidate[]`). */
    answers: jsonb("answers").notNull(),
    /** A pre-seeded area (lib/directory-known-places.ts): never evicted. */
    pinned: boolean("pinned").notNull().default(false),
    hits: integer("hits").notNull().default(0),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("directory_places_eviction_idx").on(t.pinned, t.lastUsedAt)],
);
