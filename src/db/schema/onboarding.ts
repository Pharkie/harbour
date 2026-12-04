import { boolean, date, index, pgTable, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";

import { members } from "./members.js";

/**
 * One member's move from WordPress: invited, mailed, password set, wizard
 * finished. Every active member makes this journey once, at cut-over.
 *
 * It holds dates and a resume point and **no secrets**: the token hash stays in
 * `passwordResetTokens`, which services/member-links.ts names a credential. So
 * this table is carried in the record export: "you were
 * invited on the 3rd and finished on the 19th" is the member's own record.
 *
 * `step` is what makes the wizard resumable. The email is sent once and may be
 * opened weeks later, so abandoning halfway and returning in a month has to pick
 * up where it stopped rather than start again.
 */
export const memberOnboarding = pgTable("member_onboarding", {
  memberId: uuid("member_id")
    .primaryKey()
    .references(() => members.id, { onDelete: "cascade" }),
  invitedAt: timestamp("invited_at", { withTimezone: true }),
  emailSentAt: timestamp("email_sent_at", { withTimezone: true }),
  passwordSetAt: timestamp("password_set_at", { withTimezone: true }),
  /** The resume point — a key from `ONBOARDING_STEPS` in lib/onboarding-steps.ts. */
  step: text("step"),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  /** They chose "not now". The prompt stops; the wizard stays reachable. */
  dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
  /**
   * Their ANSWER to "can we include you in Find a therapist?", which is not the
   * same as `members.directory_opt_in`.
   *
   * 🛑 The opt-in is refused while a member is unplaceable, which is the normal
   * state at the listing question, before the later steps ask where they work.
   * Gating the listing steps on the opt-in would bounce a willing member past the
   * pages that make them listable. This holds what they said; the opt-in is
   * applied once there is somewhere to find them.
   */
  wantsListing: boolean("wants_listing"),
  // EXPAND-CONTRACT: the table still has `resend_count` (integer, not null,
  // default 0) and `last_resend_at` (timestamptz). Nothing reads or writes them
  // (pages/api/welcome/resend.ts counts in services/rate-limit.ts), so they are
  // not declared here. A migration drops them in any release after the
  // one that stopped declaring them, when no version a rollback can land on
  // declares them (docs/backlog.md).
});

/**
 * The ANNUAL round: one row per member per cycle, where the table above is one
 * row per member for the one cut-over journey.
 *
 * 🛑 THE SAME WIZARD, THE OTHER MODE. `/renew` walks the steps in
 * lib/onboarding-steps.ts marked `renew`, and this is where its resume point,
 * its listing answer and its completion live. Two tables rather than one
 * because `member_onboarding` is keyed on `member_id` alone: the cut-over
 * happens once, the annual round happens every year, and a row per year has
 * nowhere to go in a table that allows one row per member.
 *
 * 🛑 `cycleEnd` IS STAMPED ON ENTRY, NOT DERIVED ON EVERY READ. Paying moves
 * `memberships.current_period_end` a year forward, so a row identified by a
 * freshly-read renewal date would stop matching itself the moment the member
 * renewed half way through the journey — losing their resume point and asking
 * them again. For a life member, who has no renewal date at all, it is the
 * anniversary of `memberships.started_at`.
 */
export const memberRenewalChecks = pgTable(
  "member_renewal_checks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    /** Which cycle this row is about — see the note above. */
    cycleEnd: date("cycle_end").notNull(),
    /** The resume point — a key from `ONBOARDING_STEPS` in lib/onboarding-steps.ts. */
    step: text("step"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    /** Their answer to the Find a therapist question FOR THIS CYCLE — the same
     *  fact, and the same reason, as `memberOnboarding.wantsListing` above. */
    wantsListing: boolean("wants_listing"),
  },
  (t) => [
    unique("member_renewal_checks_member_cycle_unique").on(t.memberId, t.cycleEnd),
    index("member_renewal_checks_member_idx").on(t.memberId, t.cycleEnd.desc()),
  ],
);
