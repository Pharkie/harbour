import { sql } from "drizzle-orm";
import { check, pgTable, primaryKey, real, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Answers Harbour has already had from a geocoder — see the migration
 * `20260904T003646_geocode_cache.sql`.
 *
 * 🛑 IT IS THERE BECAUSE NOMINATIM'S USAGE POLICY REQUIRES IT, not to shave
 * milliseconds: the free OSM endpoint asks for at most one request a second and
 * for results to be cached, and answers 429 for the best part of an hour to a
 * client that does not.
 *
 * Rows describe PLACES, not people: the normalised query string, a point, and
 * what the provider called it. No member link, so an erasure has nothing to
 * remove here and a row is the same public fact whether anybody lives there.
 *
 * Stale rows are harmless — a town does not move — so there is no sweeper, for
 * the same reason `rate_limits` has none.
 */
export const geocodeCache = pgTable(
  "geocode_cache",
  {
    /** Which service was asked: `nominatim` or `postcodes.io`. Part of the key
     *  because the same string means different things to each. */
    provider: text("provider").notNull(),
    /** The query as sent, lower-cased and whitespace-collapsed. `cacheKey()` in
     *  services/geocode.ts owns the normalisation, so read and write agree. */
    query: text("query").notNull(),
    /** Null together with `lng` = a NEGATIVE entry: the provider answered, and
     *  knows nowhere by that name. A provider that did not answer at all writes
     *  no row. `real` to match members.latitude, which these are copied into. */
    lat: real("lat"),
    lng: real("lng"),
    /** What the provider called the place it picked. Nothing branches on it; it
     *  is there so a wrong pin can be diagnosed without replaying the request. */
    displayName: text("display_name"),
    /** The country the provider named — canonical English name, resolved from
     *  Nominatim's `country_code` or postcodes.io's `country`. Kept so a member
     *  can be RE-DERIVED from an answer Harbour already holds without asking
     *  again. NULL on a negative entry, and on an older row that has none, which
     *  `rederive` re-asks. */
    country: text("country"),
    /** For a United Kingdom answer: England / Scotland / Wales / Northern
     *  Ireland as the provider said. NULL where it did not say. */
    nation: text("nation"),
    /** The region the provider named (see members.placed_region). NULL where
     *  it did not say, and on a row from before 2026-10-28, which `rederive`
     *  re-asks. */
    region: text("region"),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "geocode_cache_pk", columns: [t.provider, t.query] }),
    // Half a coordinate would put someone at 0°N 0°E, in the Atlantic.
    check("geocode_cache_point_complete", sql`(${t.lat} is null) = (${t.lng} is null)`),
  ],
);

/**
 * The one clock behind Nominatim's one-request-per-second policy — see the
 * migration `20260906T210232_geocode_rate_gate.sql`.
 *
 * 🛑 IT IS IN THE DATABASE BECAUSE THE LIMIT IS PER USER-AGENT, NOT PER
 * PROCESS. A script run with `docker compose exec` is a second bun process with
 * the same `Harbour/1.0` User-Agent; with a per-process clock, two of them make
 * two requests a second, and the endpoint answers with a 429 for the best part
 * of an hour.
 *
 * One row, claimed by a single UPSERT that returns the slot it took, so the row
 * lock does the serialising. A CLOCK and not a lock: an advisory lock held for
 * the length of a backfill would stall a member's profile save behind it.
 */
export const geocodeRateGate = pgTable("geocode_rate_gate", {
  /** Which service the clock is for — `nominatim` today, and the only one: the
   *  postcode service publishes no ceiling and is not gated. */
  provider: text("provider").primaryKey(),
  /** The next instant a request may leave this box. A caller bumps it by the
   *  interval and waits for the value it was handed. */
  nextSlotAt: timestamp("next_slot_at", { withTimezone: true }).notNull().defaultNow(),
});
