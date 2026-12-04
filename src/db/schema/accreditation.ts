import { boolean, date, index, integer, pgEnum, pgTable, real, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

import { events } from "./events.js";
import { members, ukcpRound } from "./members.js";
import { RENEWAL_KINDS } from "../../lib/reaccreditation.js";

/**
 * The annual UKCP registration renewal through the Society, per member, modelled on the Society's
 * real renewal pack (see docs/cpd-requirements.md). One submission per member
 * per round year (1 June – 31 May or 1 October – 30 September, by the
 * member's UKCP round; `year` is the year it ends in).
 *
 * A submission carries: professional-indemnity insurance, private +
 * institutional client/supervision hours, CPD entries (8 activity types in two
 * categories A/B), four fitness-to-practise declarations, and one or more
 * supervision arrangements — each signed off independently by that supervisor
 * via a tokenised link (no login). The per-supervisor sign-off is the
 * standout time-saver.
 */
// draft → submitted → (registration officer) approved | queried (needs info).
export const renewalStatus = pgEnum("renewal_status", ["draft", "submitted", "approved", "queried"]);
export const reviewDecision = pgEnum("review_decision", ["approved", "queried"]);
export const supervisionSetting = pgEnum("supervision_setting", ["private", "institutional"]);
export const supervisionFrequency = pgEnum("supervision_frequency", ["weekly", "fortnightly", "monthly", "other"]);
/** An annual renewal, or the five-year re-accreditation that replaces the
 *  annual renewal in a registrant's five-year years (lib/reaccreditation.ts). */
export const renewalKind = pgEnum("renewal_kind", RENEWAL_KINDS);

export const accreditationSubmissions = pgTable(
  "accreditation_submissions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    /** The round year, named by the year it ends in: in the June round 2025 is
     *  1 Jun 2024 – 31 May 2025, in the October round 1 Oct 2024 – 30 Sept 2025. */
    year: integer("year").notNull(),
    /** The UKCP round `year` belongs to. Copied from the member when the draft
     *  starts and follows a correction of theirs while the member can still
     *  edit it (`followRoundCorrection`); a year already filed keeps its round. */
    round: ukcpRound("round").notNull().default("june"),
    status: renewalStatus("status").notNull().default("draft"),
    /** Annual, or the five-year re-accreditation in one of the member's
     *  five-year years. Set when the draft starts and following a correction of
     *  the member's register while the member can still edit it
     *  (`followRegisterCorrection`), as `round` does. */
    kind: renewalKind("kind").notNull().default("annual"),

    // UKCP registration identity (from the registration form). The first
    // registration date is the member's (`members.ukcp_first_registered`, the
    // UKCP register).
    /** Other UKCP colleges OR modalities the member is registered with/as (free text). */
    ukcpOtherColleges: text("ukcp_other_colleges"),

    // Professional indemnity insurance — registration is not approved without
    // current cover (a hard gate in the real process).
    insuranceProvider: text("insurance_provider"),
    insurancePolicyNo: text("insurance_policy_no"),
    insuranceExpiry: date("insurance_expiry"),
    /** @deprecated the "certificate sent to the Society" checkbox — superseded by the
     *  attached certificate file below. Kept to avoid a destructive migration. */
    insuranceEvidence: boolean("insurance_evidence").notNull().default(false),
    /** The uploaded insurance certificate (object-storage key, original filename,
     *  content type): proof of current cover. */
    insuranceEvidenceKey: text("insurance_evidence_key"),
    insuranceEvidenceName: text("insurance_evidence_name"),
    insuranceEvidenceMime: text("insurance_evidence_mime"),
    /** Five-year only: does the cover include online work. Null = not answered,
     *  and always null on an annual row. */
    insuranceCoversOnline: boolean("insurance_covers_online"),

    // Private practice client + supervision hours.
    privateClientHours: real("private_client_hours").notNull().default(0),
    privateSupervisionProvidedHours: real("private_supervision_provided_hours").notNull().default(0),
    privateSupervisionPeerHours: real("private_supervision_peer_hours").notNull().default(0),

    // Institutional (NHS / charity / agency) client hours — optional.
    institutionName: text("institution_name"),
    institutionRole: text("institution_role"),
    institutionalClientHours: real("institutional_client_hours").notNull().default(0),

    // Fitness-to-practise declarations (with detail when "yes"). Nullable on
    // purpose: null = not yet answered. The member must actively choose yes/no
    // for each before the renewal can be submitted (no silent default).
    declComplaints: boolean("decl_complaints"),
    declComplaintsDetail: text("decl_complaints_detail"),
    declDisciplined: boolean("decl_disciplined"),
    declDisciplinedDetail: text("decl_disciplined_detail"),
    declCriminal: boolean("decl_criminal"),
    declCriminalDetail: text("decl_criminal_detail"),
    declSuspended: boolean("decl_suspended"),
    declSuspendedDetail: text("decl_suspended_detail"),

    /** When the member signed the declaration that the submission is accurate. */
    declarationSignedAt: timestamp("declaration_signed_at", { withTimezone: true }),

    // Five-year only: the personal reflection, typed into the form or uploaded
    // as one Word or PDF file (object-storage key, original filename, content
    // type). With both, the file stands in for the text while it is there,
    // and removing it brings the text back. Null on an annual row.
    reflection: text("reflection"),
    reflectionKey: text("reflection_key"),
    reflectionName: text("reflection_name"),
    reflectionMime: text("reflection_mime"),
    /** The annual registration fee (separate from the membership subscription),
     *  paid via its own Harbour/Stripe flow: the `contributions` row (type
     *  registration_fee) carries the payment, `feePaid` + `feePaidAt` the settled
     *  state. `feeAmountPennies` is what THIS member was charged, snapshotted when
     *  the submission was created, so a fee change mid-cycle does not move the
     *  goalposts. The current fee is a SETTING (app_settings), and there is
     *  deliberately NO column default: a default would let an insert that forgets
     *  the setting silently charge a hardcoded number. */
    feeAmountPennies: integer("fee_amount_pennies").notNull(),
    feePaid: boolean("fee_paid").notNull().default(false),
    feePaidAt: timestamp("fee_paid_at", { withTimezone: true }),

    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("accreditation_member_year_unique").on(t.memberId, t.year)],
);

/**
 * A five-year re-accreditation's summary row for one of the four years before
 * the detailed year, typed by the member because Harbour holds no renewal of
 * theirs for it: hours by category and the activity types (1–8, lib/cpd.ts),
 * no evidence. A year Harbour holds a renewal for is computed from that
 * renewal and never stored here.
 */
export const reaccreditationSummaryYears = pgTable(
  "reaccreditation_summary_years",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    submissionId: uuid("submission_id")
      .notNull()
      .references(() => accreditationSubmissions.id, { onDelete: "cascade" }),
    /** The round year summarised, named by the year it ends in. */
    year: integer("year").notNull(),
    categoryAHours: real("category_a_hours").notNull().default(0),
    categoryBHours: real("category_b_hours").notNull().default(0),
    activityTypes: integer("activity_types").array().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("reaccreditation_summary_years_submission_year_unique").on(t.submissionId, t.year)],
);

/**
 * One CPD activity. `activityType` is 1–8 (see CPD_ACTIVITY_TYPES in
 * lib/cpd.ts); types 1–4 are Category A, 5–8 Category B. Hours can be
 * fractional (e.g. 1.5). Evidence is the attached file reference.
 */
export const cpdEntries = pgTable("cpd_entries", {
  id: uuid("id").primaryKey().defaultRandom(),
  submissionId: uuid("submission_id")
    .notNull()
    .references(() => accreditationSubmissions.id, { onDelete: "cascade" }),
  activityType: integer("activity_type").notNull(),
  /** Set when this line was auto-credited from an attended Society event (links it to
   *  that event; null for member-entered lines). Event-sourced lines are
   *  non-removable and read-only — attendance is the evidence. */
  eventId: uuid("event_id").references(() => events.id, { onDelete: "set null" }),
  /** When the activity took place (the renewal pack records a date per line). */
  activityDate: date("activity_date"),
  hours: real("hours").notNull().default(0),
  description: text("description"),
  /** Optional free-text evidence reference/note (e.g. "certificate emailed"). */
  evidence: text("evidence"),
  /** An uploaded evidence file (certificate/receipt): object-storage key, original
   *  filename (for the download disposition), and content type (for serving).
   *  Null when no file is attached — the text `evidence` note may still be set. */
  evidenceKey: text("evidence_key"),
  evidenceName: text("evidence_name"),
  evidenceMime: text("evidence_mime"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("cpd_entries_submission_idx").on(t.submissionId)]);

/**
 * A supervision arrangement on a submission — the member can list several
 * (Supervisor 1, Supervisor 2, …). Each supervisor confirms *their own* block of
 * hours via a single-use tokenised link (no login); confirming sets
 * `confirmedAt` and clears the token.
 */
export const supervisionArrangements = pgTable("supervision_arrangements", {
  id: uuid("id").primaryKey().defaultRandom(),
  submissionId: uuid("submission_id")
    .notNull()
    .references(() => accreditationSubmissions.id, { onDelete: "cascade" }),
  setting: supervisionSetting("setting").notNull().default("private"),
  supervisorName: text("supervisor_name").notNull(),
  supervisorEmail: text("supervisor_email"),
  supervisorPhone: text("supervisor_phone"),
  fromDate: date("from_date"),
  toDate: date("to_date"),
  totalHours: real("total_hours").notNull().default(0),
  frequency: supervisionFrequency("frequency").notNull().default("fortnightly"),
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  /** Single-use token for this supervisor's confirmation link (null once used/none issued). */
  confirmationToken: text("confirmation_token"),
  /** When the confirmation token stops being valid (null when no token is live). */
  tokenExpiresAt: timestamp("token_expires_at", { withTimezone: true }),
  /** Offline confirmation path: a written confirmation the member uploaded on the
   *  supervisor's behalf (object-storage key, original filename, content type).
   *  When set, the arrangement is confirmed by letter rather than by email reply. */
  confirmationKey: text("confirmation_key"),
  confirmationName: text("confirmation_name"),
  confirmationMime: text("confirmation_mime"),
  /** The address the live confirmation link was EMAILED to (null when nothing
   *  went out). Cleared with the token when it is used. It is what proves the
   *  confirmer holds that inbox; the typed `supervisorEmail` alone proves nothing. */
  confirmationSentTo: text("confirmation_sent_to"),
  /** The member who confirmed: set at confirmation when the address the link was
   *  sent to is exactly one member's current email. Set null when their record is
   *  erased; the confirmation itself stands. */
  confirmedByMemberId: uuid("confirmed_by_member_id").references(() => members.id, { onDelete: "set null" }),
  confirmedByLinkedAt: timestamp("confirmed_by_linked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("supervision_arrangements_submission_idx").on(t.submissionId), index("supervision_arrangements_confirmed_by_idx").on(t.confirmedByMemberId)]);

/**
 * Registration-Officer review of a submission: the audit trail of each
 * approve / query / reject decision, plus the templated system email sent to
 * the member. One row per decision, so a submission's review history is a
 * simple ordered query.
 */
export const accreditationReviews = pgTable("accreditation_reviews", {
  id: uuid("id").primaryKey().defaultRandom(),
  submissionId: uuid("submission_id")
    .notNull()
    .references(() => accreditationSubmissions.id, { onDelete: "cascade" }),
  /** The officer who decided (null if their account is later removed). */
  officerId: uuid("officer_id").references(() => members.id, { onDelete: "set null" }),
  decision: reviewDecision("decision").notNull(),
  /** The officer's note — the query/question or the reason for rejection. */
  note: text("note"),
  /** The system email rendered for the member (subject + body). */
  emailSubject: text("email_subject"),
  emailBody: text("email_body"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("accreditation_reviews_submission_idx").on(t.submissionId)]);

/**
 * Registration-Officer additions to a submission, made during review. Two kinds,
 * distinguished by `visibleToMember`:
 *  - a PRIVATE note (visibleToMember = false): internal, the member never sees it;
 *  - a SHARED item (visibleToMember = true): a description + (usually) a file the
 *    officer attaches on the member's behalf — e.g. the member replies by email
 *    out-of-band with a missing certificate, and the officer files it here. The
 *    member sees these on their own renewal, read-only (they can't change or
 *    remove them — only the officer can).
 * `body` is the note / description (always present); the file fields are set when
 * a file is attached.
 */
export const accreditationAdminItems = pgTable("accreditation_admin_items", {
  id: uuid("id").primaryKey().defaultRandom(),
  submissionId: uuid("submission_id")
    .notNull()
    .references(() => accreditationSubmissions.id, { onDelete: "cascade" }),
  /** The officer who added it (null if their account is later removed). */
  authorId: uuid("author_id").references(() => members.id, { onDelete: "set null" }),
  /** false = private officer note; true = shared with the member (read-only). */
  visibleToMember: boolean("visible_to_member").notNull().default(false),
  /** The note text / the description of the attached file. */
  body: text("body").notNull(),
  fileKey: text("file_key"),
  fileName: text("file_name"),
  fileMime: text("file_mime"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("accreditation_admin_items_submission_idx").on(t.submissionId)]);
