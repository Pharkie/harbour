import { boolean, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * Org/app configuration — a single config row (society details, journal
 * prices, email sender). Editable from admin Settings. Membership tiers &
 * prices live in `membership_tiers`; this row is everything else.
 */
export const appSettings = pgTable("app_settings", {
  id: uuid("id").primaryKey().defaultRandom(),
  societyName: text("society_name").notNull(),
  charityNo: text("charity_no").notNull(),
  address: text("address").notNull(),
  contactEmail: text("contact_email").notNull(),
  journalDefaultAccess: text("journal_default_access").notNull(),
  /** Flat global price (pence) for a single paywalled article purchase. NULL = not
   *  configured — the journal purchase + paywall display error until it's set. */
  journalArticlePricePennies: integer("journal_article_price_pennies"),
  /** JSON array of section keys the Society has taken OFFLINE — see
   *  src/lib/site-sections.ts. '[]' means the whole site is serving. Text
   *  rather than a column each so a fourth section is not a migration. */
  sectionsOffline: text("sections_offline").notNull().default("[]"),
  /** 🛑 THE KILL SWITCH. True = the whole public site serves a holding page.
   *  Staff still get through, and /admin, /sign-in and /api are never covered —
   *  a switch that locks out the only control that turns it off is a switch
   *  nobody can dare use. See src/lib/site-offline.ts. */
  siteOffline: boolean("site_offline").notNull().default(false),
  /** SIGNED-IN ONLY. True = a signed-out visitor sees only the sign-in page,
   *  and the links Harbour emails still work. `site_offline` wins over it.
   *  Read as one of three states, `SiteMode` in src/lib/site-offline.ts. */
  siteSignedInOnly: boolean("site_signed_in_only").notNull().default(false),
  /** Flat global price (pence) for a single-issue purchase. NULL = not configured. */
  journalIssuePricePennies: integer("journal_issue_price_pennies"),
  /** The annual UKCP registration fee (pence). A SETTING, not a column default:
   *  if UKCP changes the fee that should be an admin edit, not a migration and a
   *  deploy. NULL = not configured. */
  ukcpRegistrationFeePennies: integer("ukcp_registration_fee_pennies"),
  /** The five-year re-accreditation's fee (pence), charged instead of the
   *  annual fee in a registrant's five-year year. A setting for the same reason
   *  as the annual fee. NULL = not configured. */
  ukcpReaccreditationFeePennies: integer("ukcp_reaccreditation_fee_pennies"),
  /** The UKCP renewals switch: 'on', 'testers' or 'off'. Read through
   *  `ukcpRenewalsSetting` in services/settings.ts; the rule is
   *  lib/ukcp-renewals.ts. Text so the audit entry reads as what it means. */
  ukcpRenewals: text("ukcp_renewals").notNull().default("on"),
  /** JSON array of member ids who see UKCP renewals while the switch is
   *  'testers'. */
  ukcpRenewalsTesters: text("ukcp_renewals_testers").notNull().default("[]"),
  /** The charity's HMRC Gift Aid reference. NULL = not configured, which is the
   *  state prod is in and the honest default: with no reference, donation forms
   *  collect no declaration at all and Reports show nothing claimed. We do not
   *  gather tax declarations we have no means to file. */
  giftAidHmrcReference: text("gift_aid_hmrc_reference"),
  /** How many years financial records are kept, interpolated into the erase
   *  dialog's copy. A setting so the SOCIETY asserts the number rather than a
   *  developer hard-coding it — and so the retention policy, when written,
   *  confirms or changes a value instead of a sentence. Six is HMRC's ask of a
   *  charity and a default, not a fact verified for the Society. */
  retentionYears: integer("retention_years").notNull().default(6),
  /** How long a lapsed membership waits before the auto-archive job files it
   *  away. A setting rather than a constant: it is a retention decision and the
   *  office should be able to change it without a deploy. */
  autoArchiveAfterMonths: integer("auto_archive_after_months").notNull().default(24),
  /** The undo window on a live bulk send, in seconds: how long "Send live
   *  email" waits before the first message leaves. One of 0, 10, 30, 60 — a
   *  closed list the settings screen offers as radios and `updateSettings`
   *  enforces, so this can never hold 47. **0 turns the undo off**: the
   *  campaign never enters `starting` and there is no Send now / Cancel
   *  window. Read through `sendCountdownSeconds()`; options and default in
   *  src/lib/send-countdown.ts. Governs a send a HUMAN just pressed. */
  bulkSendCountdownSeconds: integer("bulk_send_countdown_seconds").notNull().default(30),
  /** What a NEW issue's calls for contributions start as — a JSON object of
   *  { enabled, audienceKey, calls: [{ offsetDays, template }] }, read and
   *  written through src/lib/journal-calls.ts. A LIST, so a new issue may start
   *  with none, one or six, each with its own template. The timeline itself is NOT here:
   *  it belongs to each issue (`journal_issues.submissions_close_at` and the
   *  `journal_issue_calls` rows), the way an event's reminders belong to the
   *  event. This is only the starting point.
   *
   *  The default is spelled out here rather than imported because no schema file
   *  imports anything but drizzle and its siblings.
   *  `tests/unit/scheduled-emails.test.ts` pins this literal, the migration's and
   *  DEFAULT_JOURNAL_CALL_DEFAULTS to each other, so the mirror cannot drift in
   *  silence — the same guard the event ticket tiers have. */
  journalCallDefaults: text("journal_call_defaults")
    .notNull()
    .default('{"sendAtTime":"09:00","audienceKey":"","calls":[{"offsetDays":84,"template":"call"},{"offsetDays":14,"template":"reminder"}]}'),
  /** Which events the ExCo ticket comp applies to: 'all_events',
   *  'except_conferences' or 'none'. Read and written through src/lib/event-comp.ts.
   *
   *  A SETTING because it is the committee's decision, not the code's. The
   *  default is that a committee member does not get a free conference ticket;
   *  the committee's answer flips a switch. Text rather than a boolean so the
   *  audit entry reads as what it means. */
  committeeTicketScope: text("committee_ticket_scope").notNull().default("except_conferences"),
  /** Whether the joining and renewal wizard asks the equality monitoring
   *  survey. Off until the trustees settle its lawful basis and retention; off
   *  stops the asking and leaves every answer already held where it is. Read
   *  through `equalitySurveyEnabled` in services/settings.ts. */
  equalitySurveyEnabled: boolean("equality_survey_enabled").notNull().default(false),
  /** How far back `membership_periods` is a real answer. Before it, the honest
   *  statement is "not recorded", not zero — see migration 0114. */
  membershipHistoryFrom: timestamp("membership_history_from", { withTimezone: true }),
  /** How far back the directory listing counters are a real answer. Set when
   *  the tables were created; before it the honest statement is "not recorded",
   *  not zero. See docs/directory-stats.md. */
  directoryStatsFrom: timestamp("directory_stats_from", { withTimezone: true }),
  /** Pause-all for API keys (services/api-keys.ts): set = no key works. */
  apiKeysPausedAt: timestamp("api_keys_paused_at", { withTimezone: true }),
  emailFromName: text("email_from_name").notNull(),
  emailFromEmail: text("email_from_email").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
