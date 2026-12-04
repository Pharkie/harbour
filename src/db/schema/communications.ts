import { boolean, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { deliveryStamp } from "../../lib/email-only-to.js";
import { emailCampaigns } from "./email.js";
import { members } from "./members.js";

/**
 * Member communications log: the record of emails (and later other channels)
 * sent to a member, so a member's record shows what we've sent them. One row
 * per recipient, so per-member history is a simple query even for a broadcast.
 */
export const memberCommunications = pgTable("member_communications", {
  id: uuid("id").primaryKey().defaultRandom(),
  memberId: uuid("member_id")
    .notNull()
    .references(() => members.id, { onDelete: "cascade" }),
  /** email | post | sms (future). */
  channel: text("channel").notNull().default("email"),
  /** What sent it: direct (one member), broadcast (a campaign), or a feature's own kind ('event-reminder', 'mailchimp-campaign', …). */
  kind: text("kind").notNull().default("direct"),
  subject: text("subject").notNull(),
  body: text("body"),
  /** Who sent it: the staff member's id, or "system" for an automated send. */
  sentBy: text("sent_by"),
  /** Links a broadcast row to its campaign, so a member's record shows which
   *  campaign reached them and the campaign view can roll up its recipients. */
  campaignId: uuid("campaign_id").references(() => emailCampaigns.id, { onDelete: "set null" }),
  /** Reference to the thing in an OUTSIDE system that produced this row (e.g.
   *  "mailchimp:abc123"). Generic so any extension writing to a member's timeline
   *  dedupes the same way; a partial unique index on (member_id, external_ref)
   *  makes those imports idempotent in the database, not just in code. */
  externalRef: text("external_ref"),
  /**
   * The addresses this went to INSTEAD of the member's own, when
   * `EMAIL_REDIRECT_TO` was diverting mail (lib/email-redirect.ts), or
   * `STAFF_ONLY_STAMP` when it was written while `EMAIL_ONLY_TO=staff`
   * (lib/email-only-to.ts): then the member received it only if they hold a
   * staff role, which `reachedMember` asks. NULL on every ordinary row.
   *
   * 🛑 IT IS STAMPED BY A COLUMN DEFAULT, NOT BY ITS CALLERS. Rows land here
   * from more than a dozen places across the services, and a stamp every one of
   * them had to remember is a stamp the next one will not carry. `$defaultFn`
   * runs for any insert that omits the field, including the per-row defaults of
   * a `.values([...])` broadcast, so the guarantee is structural: while mail is
   * being diverted, a row written is a row marked.
   *
   * The two that pass it explicitly are the two that must NOT be stamped:
   * mailchimp-sync.ts, whose rows record somebody ELSE'S send, and db/seed.ts,
   * whose rows are fixtures.
   *
   * What it means, exactly: "at the moment this row was written, mail was going
   * to these addresses instead" — so the member's timeline says the email
   * happened and says the member did not receive it, which is the pair the
   * office needs. A row it is set on is not evidence the message was delivered
   * to those addresses either; that is what the SES message id is for.
   */
  redirectedTo: text("redirected_to")
    .$type<string | null>()
    .$defaultFn(() => deliveryStamp()),
  sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  // A member's record reads its timeline by member; the campaign view rolls up by campaign.
  index("member_communications_member_idx").on(t.memberId),
  // The reminders' once-only check, a band at a time (`alreadySentAll`).
  index("member_communications_member_kind_idx").on(t.memberId, t.kind),
  index("member_communications_campaign_idx").on(t.campaignId),
]);

/**
 * Mailchimp campaigns we've already imported. Campaigns are authored + sent
 * entirely in Mailchimp, so Harbour discovers them after the fact; this table is
 * what makes that discovery idempotent and shows where a timeline row came from.
 */
export const mailchimpCampaigns = pgTable("mailchimp_campaigns", {
  /** Mailchimp's own campaign id — a string, which is why it can't reuse
   *  member_communications.campaignId (an FK to Harbour's own campaigns). */
  id: text("id").primaryKey(),
  recipientsImported: integer("recipients_imported").notNull().default(0),
  importedAt: timestamp("imported_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The PUBLIC contact relay's log — what a visitor sent the Society through the
 * contact page or a "Send us a message" block, and what became of it.
 *
 * Not `member_communications`: that is the CRM record of what WE sent a member,
 * one row per recipient member, and a visitor writing in has no member record.
 * This is the mirror of `directory_enquiries` — the same one-way hashes, the
 * same outcome vocabulary — for messages aimed at a Society mailbox rather than
 * at a listed therapist.
 *
 * 🛑 NO MESSAGE BODY. The log answers "did that go?" and "is somebody working
 * through the site?"; keeping what people wrote would make it a copy of the
 * Society's correspondence with no retention rule attached to it.
 */
export const contactMessages = pgTable("contact_messages", {
  id: uuid("id").primaryKey().defaultRandom(),
  /** office | membership | journal | events | reviews — the KEY, never the
   *  address. `reviews` is the Book Review Editor, the one recipient that is a
   *  person; her address is resolved server-side and reaches nothing here. */
  recipient: text("recipient").notNull(),
  /** sent · email_dormant · rate_limited · honeypot · invalid · send_failed
   *  — `sent` means DELIVERED; see ContactOutcome in services/contact-messages.ts. */
  outcome: text("outcome").notNull(),
  /** The page it was sent from, so a block attracting spam can be found. */
  sourcePath: text("source_path"),
  senderEmailSha256: text("sender_email_sha256"),
  senderIpSha256: text("sender_ip_sha256"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("contact_messages_created_idx").on(t.createdAt),
  index("contact_messages_sender_idx").on(t.senderEmailSha256),
]);

/** One row per system email handed to the sender (services/system-emails.ts `sendSystemEmail`): what the System emails screen counts. */
export const systemEmailSends = pgTable(
  "system_email_sends",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    key: text("key").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
    /** The beta's sending limit or a redirect kept it from its recipient. */
    held: boolean("held").notNull().default(false),
  },
  (t) => [index("system_email_sends_key_sent_idx").on(t.key, t.sentAt)],
);
