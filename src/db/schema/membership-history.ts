import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

import { members, membershipTiers, memberships } from "./members.js";

/**
 * When each member was actually a member — one row per RUN, not per member.
 *
 * `memberships` holds one row per member and describes what they are today; this
 * describes what they have been. The difference matters because 171 of the 1,138
 * people in the WordPress source have more than one membership record, which is
 * lapse-and-rejoin history that a one-row-per-member table cannot represent.
 *
 * See migration 0114 for the full reasoning, and `lib/membership-history.ts` for
 * the one definition of what "a member on this date" means.
 */
export const membershipPeriods = pgTable(
  "membership_periods",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    /** The tier held for THIS run. Null where the source doesn't name a mappable
     *  plan — the period still counts towards the headcount, which is the
     *  question this table answers. */
    tierId: uuid("tier_id").references(() => membershipTiers.id, { onDelete: "set null" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    /** Null means STILL RUNNING, never "unknown" — an unknown period is not
     *  recorded at all. A null that means two things is how a chart starts lying. */
    endedAt: timestamp("ended_at", { withTimezone: true }),
    /** The source's own word for why it ended. For auditing the import, never for
     *  the count. */
    endedReason: text("ended_reason"),
    /** 'wp-import' or 'harbour' — which decides how much to trust the edges, and
     *  lets the cut-over re-import replace only its own rows. */
    source: text("source").notNull().$type<MembershipPeriodSource>(),
    /** The WP post id, so a re-import updates rather than duplicates. */
    sourceRef: text("source_ref"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("membership_periods_span_idx").on(t.startedAt, t.endedAt),
    index("membership_periods_member_idx").on(t.memberId, t.startedAt),
    /** One open period per member: two would double-count them in every
     *  point-in-time figure. A reconciler bug should hit this rather than
     *  quietly inflate the membership numbers. */
    uniqueIndex("membership_periods_one_open_idx").on(t.memberId).where(sql`${t.endedAt} IS NULL`),
    uniqueIndex("membership_periods_source_ref_idx")
      .on(t.source, t.sourceRef)
      .where(sql`${t.sourceRef} IS NOT NULL`),
    check("membership_periods_ordered", sql`${t.endedAt} IS NULL OR ${t.endedAt} >= ${t.startedAt}`),
    check("membership_periods_source", sql`${t.source} IN ('wp-import', 'harbour')`),
  ],
);

export type MembershipPeriodSource = "wp-import" | "harbour";

/**
 * Where each member came from, recorded at the moment they were moved: tier ids,
 * because `audit_log` records names and `memberships` overwrites the previous
 * value. The renewal step reads it to say which tier a member has just left.
 */
export const membershipTierChanges = pgTable(
  "membership_tier_changes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** What the member's own record reads back — their tier history. */
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    /** What the change is actually a fact ABOUT. Stays right if a member ever
     *  holds more than one membership row. */
    membershipId: uuid("membership_id")
      .notNull()
      .references(() => memberships.id, { onDelete: "cascade" }),
    /** 🛑 RESTRICT, not SET NULL. A row whose `from_tier_id` had been nulled would
     *  say a member moved from nowhere — worse than no row, because it still
     *  looks like provenance. Tiers are archived rather than deleted; this makes
     *  that a rule the database keeps rather than a habit the code has. */
    fromTierId: uuid("from_tier_id")
      .notNull()
      .references(() => membershipTiers.id, { onDelete: "restrict" }),
    toTierId: uuid("to_tier_id")
      .notNull()
      .references(() => membershipTiers.id, { onDelete: "restrict" }),
    changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
    /** Denormalised for the same reason `audit_log` denormalises it: the entry
     *  has to stay readable after the staff member who made it is erased. */
    actorId: uuid("actor_id").references(() => members.id, { onDelete: "set null" }),
    actorLabel: text("actor_label").notNull(),
    reason: text("reason").notNull().$type<TierChangeRecordReason>(),
    /** The sentence a person would want a year later. Null where the reason
     *  says it all. */
    context: text("context"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("membership_tier_changes_member_idx").on(t.memberId, t.changedAt.desc()),
    check("membership_tier_changes_reason", sql`${t.reason} IN ('correction', 'change', 'tier_archived')`),
    /** A move to the tier you are already on is not a move. */
    check("membership_tier_changes_moved", sql`${t.fromTierId} <> ${t.toTierId}`),
  ],
);

/**
 * Why a member's tier moved.
 *
 * `change`     — every change the office or a finishing student makes; the new
 *                rate applies from the next renewal.
 * `correction`, `tier_archived` — older rows only: a data fix, and a move by the
 *                retired archive-and-move flow. Nothing writes them now.
 */
export type TierChangeRecordReason = "correction" | "change" | "tier_archived";
