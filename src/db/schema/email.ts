import { boolean, index, integer, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, unique, uuid } from "drizzle-orm/pg-core";

import { apiKeys } from "./api-keys.js";
import { events } from "./events.js";
import { members } from "./members.js";
import type { EmailBlock } from "../../services/email-templates.js";

/**
 * In-house email marketing, bulk and transactional both on SES. A campaign is
 * one send to an audience; a recipient row per person carries the delivery
 * lifecycle, updated as SES publishes delivery, bounce, complaint and click
 * events. Stats roll up from the recipient rows.
 */

// `starting` is the countdown: claimed, recipients queued, nothing dispatched
// yet (see `sendsAt`). How long it lasts is a setting — Emails -> Email
// settings, 0/10/30/60 seconds — and at 0 a send NEVER ENTERS THIS STATE: it is
// claimed straight into `sending`, with no undo (services/campaigns.ts).
// `paused` and `cancelled` are states of a send IN PROGRESS: the
// drain stops dispatching after the messages in flight land. Paused rows stay
// `queued` and a resume picks them up; cancelling settles them as `cancelled`
// and is final.
export const campaignStatus = pgEnum("email_campaign_status", ["draft", "starting", "sending", "paused", "cancelled", "sent", "failed"]);

// Per-recipient lifecycle. Suppressed = not sent (unsubscribed / prior bounce).
export const recipientStatus = pgEnum("email_recipient_status", [
  "queued",
  "suppressed",
  "sent",
  "delivered",
  "clicked",
  "bounced",
  "complained",
  "failed",
  // Never sent to, on purpose — the send was cancelled while they were still
  // queued. 🛑 NOT `failed`: the report has to say "412 sent, 268 not sent"
  // without accusing SES of losing 268 emails.
  "cancelled",
]);

export const emailCampaigns = pgTable("email_campaigns", {
  id: uuid("id").primaryKey().defaultRandom(),
  subject: text("subject").notNull(),
  /** The ordered blocks (text / heading / image / button / divider) the
   *  office builds up. */
  blocks: jsonb("blocks").$type<EmailBlock[]>(),
  /** Marketing category (see lib/email-prefs.ts) — decides which per-member
   *  category preference gates this send, on top of the marketing master switch
   *  + suppression. Defaults to newsletter (also the value for legacy rows). */
  category: text("category").notNull().default("newsletter"),
  /** Human label for the audience, e.g. "All active members". */
  segment: text("segment").notNull().default(""),
  /** The audience source the campaign targets — a saved view, an ad-hoc list
   *  of member ids, OR a past event's bookers. At most one is set on a draft;
   *  all null for legacy/sent campaigns. Reopen the draft with the right
   *  audience selected. */
  audienceViewId: uuid("audience_view_id"),
  audienceMemberIds: jsonb("audience_member_ids").$type<string[]>(),
  /** "Booked <event>": the people who held a live place on this past event.
   *  The fourth source, checked last by `audienceOf`, so a draft an older
   *  version re-targeted keeps what that version chose. */
  audienceEventId: uuid("audience_event_id").references(() => events.id, { onDelete: "set null" }),
  /** Test-send recipients saved with the draft (so they persist on Save draft). */
  testEmails: jsonb("test_emails").$type<string[]>(),
  /** Chosen role mailbox on the organisation's domain to send from (null = default sender). Validated
   *  against the allowlist in lib/email-senders.ts. */
  fromAddress: text("from_address"),
  /** Whether the send respects marketing consent (master opt-in + per-category
   *  opt-out). Default true. The composer only lets this be turned OFF for an
   *  ad-hoc list of hand-picked individuals (essential/transactional notices);
   *  bulk view/event sends are always true. Deliverability suppression (hard
   *  bounces / complaints) is applied regardless of this flag. */
  respectOptOut: boolean("respect_opt_out").notNull().default(true),
  status: campaignStatus("status").notNull().default("draft"),
  recipientCount: integer("recipient_count").notNull().default(0),
  suppressedCount: integer("suppressed_count").notNull().default(0),
  /** Bookings/conversions attributed to this campaign (a recipient booked an
   *  event they reached via a tracked link from it). */
  convertedCount: integer("converted_count").notNull().default(0),
  sentBy: text("sent_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp("sent_at", { withTimezone: true }),
  /** A future send time + who scheduled it. A draft with scheduledAt set is
   *  "scheduled": a pg-boss job fires at that time and runs the send under the
   *  scheduler's authority. Cleared on send/unschedule; reschedule overwrites it
   *  (the stale job no-ops on a scheduledAt mismatch). */
  scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
  scheduledBy: uuid("scheduled_by").references(() => members.id, { onDelete: "set null" }),
  /** The API key that scheduled it, when one did: the send is held while the
   *  key is paused and cancelled when it is deleted (services/campaigns.ts
   *  `runScheduledSend`). Null for a person's own schedule. */
  scheduledByKey: uuid("scheduled_by_key").references(() => apiKeys.id, { onDelete: "set null" }),
  /** When it was scheduled (`scheduledAt` is when it sends): a refused send
   *  tells the owner of any key that wrote to it since (services/api-key-guard.ts
   *  `scheduledSendRefused`). */
  scheduledOn: timestamp("scheduled_on", { withTimezone: true }),
  /** What a scheduled campaign said and to whom when it was scheduled:
   *  `<scheduledAt ms>:<digest>` of its subject, body, sender and audience
   *  (services/campaigns.ts `scheduleDigest`). The send refuses a campaign
   *  that no longer matches. A digest for another time is from an earlier
   *  schedule, and is read as none. */
  scheduledDigest: text("scheduled_digest"),
  /** How many people it reached when scheduled, read only beside a
   *  `scheduledDigest` for the same time. The send refuses a campaign whose
   *  audience has grown well past it (services/campaigns.ts `runScheduledSend`). */
  scheduledRecipients: integer("scheduled_recipients"),
  /** The countdown's fire time: while `status = 'starting'` the drain
   *  dispatches nothing until now() passes this. Distinct from `scheduledAt`,
   *  which marks a DRAFT awaiting a future send — here the audience is already
   *  resolved and the recipients already queued.
   *
   *  🛑 ALSO SET ON A 0-SECOND SEND, to the moment of the click — the campaign
   *  is `sending` rather than `starting`, so nothing reads it as a countdown,
   *  and `sends_at - sent_at` remains the wait the office chose (which is what
   *  the header ring measures the arc against). */
  sendsAt: timestamp("sends_at", { withTimezone: true }),
});

// Deliverability suppression — addresses we must NOT send to (hard bounces /
// spam complaints), distinct from consent (marketing_opt_in). Keyed by email,
// since a bounce is about the address. The audience query excludes these.
export const suppressionReason = pgEnum("email_suppression_reason", ["bounce", "complaint", "manual"]);
export const emailSuppressions = pgTable("email_suppressions", {
  email: text("email").primaryKey(),
  reason: suppressionReason("reason").notNull(),
  detail: text("detail"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * An address the mailing list may hold for a person besides what their record
 * says now (services/mailchimp-sync.ts): a sign-in email they no longer use, or
 * one Harbour itself put on the list, which becomes that when it changes.
 * `theirs` is the evidence that the contact is this person's; without it
 * Harbour leaves the contact alone. `archivedFrom` is the audience it has been
 * dealt with in. `noteId` is the office note written about it.
 */
export const mailchimpFormerAddresses = pgTable(
  "mailchimp_former_addresses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    audienceId: text("audience_id").notNull(),
    email: text("email").notNull(),
    noteId: uuid("note_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    archivedFrom: text("archived_from"),
    /** When archiving it first failed. On a current address: a write adding it
     *  got no answer. */
    firstFailedAt: timestamp("first_failed_at", { withTimezone: true }),
    theirs: boolean("theirs").notNull().default(false),
    /** It was the person's address, never yet changed by the office, when they
     *  had not been asked about the newsletter: their subscription may move from
     *  here once the new address is confirmed, proved theirs or not. */
    mayMove: boolean("may_move").notNull().default(false),
    /** When Harbour last archived this address in `audienceId`. Never cleared:
     *  a later yes must be later than it. */
    harbourArchivedAt: timestamp("harbour_archived_at", { withTimezone: true }),
    /** It was subscribed then, so current consent brings it back. False once it
     *  is on the list again, the address changes, or staff opt them in. */
    harbourArchivedSubscribed: boolean("harbour_archived_subscribed").notNull().default(false),
    /** Archived after this member's spam complaint: only their own later yes,
     *  with the address off the do-not-email list, brings it back. */
    complained: boolean("complained").notNull().default(false),
    /** The note saying the address was left archived despite their yes. */
    leftOffNoteId: uuid("left_off_note_id"),
    /** Mailchimp would not take the archived contact back then: it is left alone
     *  until a later yes. Null once it is on the list. */
    reviveRefusedAt: timestamp("revive_refused_at", { withTimezone: true }),
  },
  (t) => [unique("mailchimp_former_addresses_audience_email").on(t.audienceId, t.email)],
);

// Per-member, per-category marketing opt-OUT. Absence of a row = subscribed
// (default true, like a fresh member's marketing_opt_in), so we only store the
// exceptions — mirrors email_suppressions as a not-exists exclusion in the
// audience query. `category` is a lib/email-prefs.ts key (kept as text so a new
// category needs no enum migration). Distinct from marketing_opt_in (the master
// switch) and email_suppressions (deliverability, keyed by address).
export const memberEmailPrefs = pgTable(
  "member_email_prefs",
  {
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    category: text("category").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.memberId, t.category] })],
);

/**
 * Which staff have ASKED to be told when something needs them.
 *
 * 🛑 PRESENCE MEANS SUBSCRIBED — the opposite of `member_email_prefs` above, and
 * the inversion is deliberate. A member is on the newsletter until they say
 * otherwise, so that table stores opt-OUTS; nobody is on a work queue until they
 * say they want it, so this one stores opt-INS. Default off, for everybody,
 * including the membership secretary.
 *
 * 🛑 AND THE ROW IS NOT THE PERMISSION. Whether somebody may act on a free-year
 * application is `people:write`, asked at the service on every call and again at
 * every send; this row says only that they want the email. Somebody demoted
 * keeps the row and stops receiving — the alternative leaks applicant names and
 * stated courses to a person who can no longer open the record.
 *
 * `kind` is a `lib/staff-notifications.ts` key, kept as text so a second
 * notification is a row rather than a migration.
 */
export const staffNotificationPrefs = pgTable(
  "staff_notification_prefs",
  {
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.memberId, t.kind] }), index("staff_notification_prefs_kind_idx").on(t.kind)],
);

export const emailRecipients = pgTable(
  "email_recipients",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    campaignId: uuid("campaign_id")
      .notNull()
      .references(() => emailCampaigns.id, { onDelete: "cascade" }),
    memberId: uuid("member_id").references(() => members.id, { onDelete: "set null" }),
    email: text("email").notNull(),
    status: recipientStatus("status").notNull().default("queued"),
    /** SES message id — correlates async delivery/bounce/open/click events. */
    providerMessageId: text("provider_message_id"),
    /** The addresses this recipient's copy actually went to, when
     *  `EMAIL_REDIRECT_TO` was diverting mail (lib/email-redirect.ts), or
     *  `STAFF_ONLY_STAMP` when it went out while `EMAIL_ONLY_TO=staff`
     *  (lib/email-only-to.ts; it reached them only if they hold a staff role).
     *  NULL on every ordinary row.
     *
     *  🛑 SET AT SEND TIME, NOT AT QUEUE TIME — which is why this one is written
     *  by `drainCampaign` explicitly rather than by a column default like its
     *  neighbour on `member_communications`. A recipient row is created when the
     *  campaign is queued and may sit there for hours; what matters is where the
     *  message went when it went, and `status = 'sent'` beside a redirect is the
     *  pair that stops "sent" meaning "she got it". */
    redirectedTo: text("redirected_to"),
    /** True once this recipient followed a tracked link from the campaign. */
    clickedAt: timestamp("clicked_at", { withTimezone: true }),
    /** Set when this recipient booked an event attributed to the campaign. */
    convertedAt: timestamp("converted_at", { withTimezone: true }),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    lastEventAt: timestamp("last_event_at", { withTimezone: true }),
  },
  (t) => [
    // Stats roll-ups + the campaign drain scan by campaign; SES events look up by
    // provider message id; the member timeline + GDPR erase scan by member.
    index("email_recipients_campaign_idx").on(t.campaignId),
    index("email_recipients_provider_msg_idx").on(t.providerMessageId),
    index("email_recipients_member_idx").on(t.memberId),
  ],
);

/**
 * Saved campaign templates: a named, reusable subject + block set the office can
 * start a new campaign from, or save the current draft as. Pure content — no
 * audience/recipients (those are chosen per send). createdBy is informational
 * (set null if the author is erased).
 */
export const emailCampaignTemplates = pgTable("email_campaign_templates", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  subject: text("subject").notNull().default(""),
  blocks: jsonb("blocks").$type<EmailBlock[]>().notNull().default([]),
  createdBy: uuid("created_by").references(() => members.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Office-editable copy for the fixed automated ("system") emails — password
 * reset, payment-failure, renewal reminders, etc. One row per template key,
 * created only when someone edits that template; every copy field is nullable
 * (NULL = use the built-in default in lib/system-email-templates.ts), so an
 * override can replace just the subject and inherit the rest. Placeholders like
 * {first_name} are filled at send time; the CTA *link* is never stored here (it
 * stays code-controlled — the office edits its label, not its destination).
 */
export const systemEmailOverrides = pgTable("system_email_overrides", {
  key: text("key").primaryKey(),
  subject: text("subject"),
  heading: text("heading"),
  body: text("body"),
  ctaLabel: text("cta_label"),
  footerNote: text("footer_note"),
  updatedBy: uuid("updated_by").references(() => members.id, { onDelete: "set null" }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
