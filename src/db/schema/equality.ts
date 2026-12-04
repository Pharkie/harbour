import { date, index, pgTable, primaryKey, text, uuid } from "drizzle-orm/pg-core";

import { members } from "./members.js";

/**
 * Equality monitoring (design §79). Two tables with no way to join them, which
 * is the design rather than a consequence of it.
 *
 * 🛑 `equalityResponses` HAS NO MEMBER COLUMN AND MUST NEVER GAIN ONE. The form
 * tells the member that nobody at the Society can look up what they said; that
 * is true only while this table has no route to a person. `tests/unit/
 * equality-separation.test.ts` reads this schema and fails on any column
 * referencing members, and on any timestamp column at all.
 *
 * The timestamp half is the one that looks like an oversight. Two tables with no
 * foreign key are still joinable by their clocks: order both by submission time
 * and the rows pair up. `submittedMonth` is a month, so that join says nothing,
 * and the report never wanted finer than a cycle anyway.
 */
export const equalityResponses = pgTable(
  "equality_responses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The unit the report counts by, e.g. "2026". */
    cycle: text("cycle").notNull(),
    submittedMonth: date("submitted_month").notNull(),
    /**
     * Every answer is nullable and every set stores `prefer-not-to-say` as a real
     * value. NULL means the question was passed over; `prefer-not-to-say` means
     * the member chose it. They are different facts and the report separates them.
     */
    ageBand: text("age_band"),
    gender: text("gender"),
    genderDescribe: text("gender_describe"),
    genderMatchesBirthSex: text("gender_matches_birth_sex"),
    ethnicGroup: text("ethnic_group"),
    ethnicDescribe: text("ethnic_describe"),
    disability: text("disability"),
    religion: text("religion"),
    religionDescribe: text("religion_describe"),
    earnerOccupation: text("earner_occupation"),
    /**
     * ── THE STAMPS ────────────────────────────────────────────────────────
     *
     * Six coarse facts about the member, written beside the answers at the
     * moment they are recorded, so the Society's report can cross a protected
     * characteristic with a region or a membership type ("how many women are in
     * Scotland").
     *
     * 🛑 STILL NO MEMBER ID, AND THESE ARE NOT ONE. Every value is a band or a
     * name from a short list (see `EQUALITY_STAMPS` in lib): never free text,
     * never a date, never an identifier. There is no column here that names a
     * person and no way to join back to one.
     *
     * 🛑 The row is still close to identifying (country + membership + years for an
     * international member), which is what the denominator floor is for: the
     * report refuses any view fewer than `EQUALITY_MIN_PEOPLE` people match (see
     * `equalityAggregate`).
     *
     * 🛑 NULLABLE FOR EVER. A row recorded before the stamps existed keeps NULL and
     * cannot be backfilled, because there is nobody to ask. The report says so
     * rather than counting those rows as "unknown".
     *
     * Named without the word "member" on purpose: `tests/unit/
     * equality-separation.test.ts` fails any column matching /member|person|
     * user|email|account/, the guard that keeps this table honest.
     */
    stampedCountry: text("stamped_country"),
    stampedUkNation: text("stamped_uk_nation"),
    /** The membership tier's NAME, as the office reads it ("Full member"). */
    stampedTier: text("stamped_tier"),
    /** Banded from the member's free-text pronouns — `pronounBand` in lib. */
    stampedPronouns: text("stamped_pronouns"),
    /** Whether they have recorded access needs, never the words — `accessBand`. */
    stampedAccessNeeds: text("stamped_access_needs"),
    /** How long a member, banded — `yearsBand`. Never a join date. */
    stampedYearsBand: text("stamped_years_band"),
  },
  (t) => [index("equality_responses_cycle_idx").on(t.cycle)],
);

/**
 * Who was asked, and whether they answered. **Never what they said.** This is
 * what gives the Reports card its response rate and stops a member being asked
 * twice in a cycle, with no link to the answers.
 *
 * Member-linked, so it is carried in the member export and deleted by an
 * erasure — the answers themselves are neither, because there is no row that is
 * theirs. The form states that price above the first question.
 */
export const equalityPrompts = pgTable(
  "equality_prompts",
  {
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    cycle: text("cycle").notNull(),
    /** `pending` | `responded` | `skipped` */
    state: text("state").notNull(),
    /**
     * 🛑 A DAY, NEVER A MOMENT, for the same reason the answers store a month: a
     * timestamp written microseconds after the answer row would pair the two tables
     * by order. Nothing needs finer: the cycle is the key, and the only questions
     * asked of this row are whether the member was asked this cycle and what they
     * did about it.
     */
    updatedAt: date("updated_at", { mode: "date" }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.memberId, t.cycle] })],
);
