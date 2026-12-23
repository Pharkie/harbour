// The audit verbs `campaign.`, `email.` (lib/audit-actions.ts): each verb, its label and
// its Activity kind. Client-safe.

import type { AuditKind } from "../audit-actions.js";

export const EMAILS_AUDIT_ACTIONS = [
  // Controls over a send that is ALREADY RUNNING. Sending itself is not audited
  // here: a campaign row carries `sent_by` and the recipients carry their own
  // outcomes. Stopping one is the only way a member who was going to be written
  // to is not, and nothing else records who decided that.
  "campaign.paused",
  "campaign.resumed",
  "campaign.cancelled",
  "campaign.started",
  // A scheduled send refused because its words or audience changed after it
  // was scheduled (services/campaigns.ts `runScheduledSend`).
  "campaign.scheduled_send_refused",
  // A scheduled send an API key made, not sent because the key was paused at
  // its time (or past its expiry), or taken off its schedule because the key was deleted
  // (services/campaigns.ts `takeOffSchedule`). Each is a draft again.
  "campaign.scheduled_send_held_key_paused",
  "campaign.scheduled_send_held_key_expired",
  "campaign.scheduled_send_held_key_narrowed",
  "campaign.schedule_cancelled_key_deleted",
  // A draft email an API key made (the create_campaign_draft tool). Nothing
  // is sent: a person sends or schedules it in Harbour.
  "campaign.drafted",
  // The ordinary email writes an API key makes (services/mcp-emails.ts): a
  // draft changed, a schedule taken off, a template saved, a test sent to the
  // key's owner.
  "campaign.draft_changed",
  "campaign.unscheduled",
  "campaign.template_saved",
  "email.test_sent",
  /** A key put an image into a draft (services/mcp-emails.ts). */
  "email.image_added",
  // A draft or a saved template deleted for good, in Harbour or by a key once
  // its owner allowed it.
  "campaign.draft_deleted",
  "campaign.template_deleted",
  // A send or a schedule an API key made, once its owner allowed it (the
  // send_campaign tool): Activity says which key.
  "campaign.sent",
  "campaign.scheduled",
  // A call for contributions or proposals taken off its schedule, its draft
  // left behind (services/scheduled-emails.ts `removeRow`).
  "campaign.call_withdrawn",
  // How long a live send waits before anything leaves. Audited like the four
  // above: setting it to "Off" means no window in which a send can be stopped,
  // decided quietly on a settings screen.
  "email.send_countdown_changed",
  // A system email reworded with an API key, once its owner allowed it
  // (services/agent-changes.ts).
  "email.system_email_changed",
] as const;
type EmailsAuditAction = (typeof EMAILS_AUDIT_ACTIONS)[number];

export const EMAILS_AUDIT_LABELS: Record<EmailsAuditAction, string> = {
  "campaign.paused": "Send paused",
  "campaign.resumed": "Send resumed",
  "campaign.cancelled": "Send cancelled",
  "campaign.started": "Send started early",
  "campaign.scheduled_send_refused": "Scheduled send stopped: changed after scheduling",
  "campaign.scheduled_send_held_key_paused": "Scheduled send stopped: its key was paused",
  "campaign.scheduled_send_held_key_expired": "Scheduled send stopped: its key has expired",
  "campaign.scheduled_send_held_key_narrowed": "Scheduled send stopped: its key can no longer send email",
  "campaign.schedule_cancelled_key_deleted": "Scheduled send cancelled: its key was deleted",
  "campaign.drafted": "Drafted an email",
  "campaign.draft_changed": "Changed a draft email",
  "campaign.unscheduled": "Took an email off its schedule",
  "campaign.template_saved": "Saved an email template",
  "campaign.draft_deleted": "Deleted a draft email",
  "campaign.template_deleted": "Deleted an email template",
  "email.test_sent": "Sent a test email",
  "email.image_added": "Added an image to a draft email",
  "campaign.sent": "Sent an email",
  "campaign.scheduled": "Scheduled an email",
  "campaign.call_withdrawn": "Took a call's email off its schedule",
  "email.send_countdown_changed": "Delay before a live send changed",
  "email.system_email_changed": "Changed a system email's wording",
};

export const EMAILS_AUDIT_KIND: Record<EmailsAuditAction, AuditKind> = {

  "campaign.paused": "emails",
  "campaign.resumed": "emails",
  "campaign.cancelled": "emails",
  "campaign.started": "emails",
  "campaign.scheduled_send_refused": "emails",
  "campaign.scheduled_send_held_key_paused": "emails",
  "campaign.scheduled_send_held_key_expired": "emails",
  "campaign.scheduled_send_held_key_narrowed": "emails",
  "campaign.schedule_cancelled_key_deleted": "emails",
  "campaign.drafted": "emails",
  "campaign.draft_changed": "emails",
  "campaign.unscheduled": "emails",
  "campaign.template_saved": "emails",
  "campaign.draft_deleted": "emails",
  "campaign.template_deleted": "emails",
  "email.test_sent": "emails",
  "email.image_added": "emails",
  "campaign.sent": "emails",
  "campaign.scheduled": "emails",
  "campaign.call_withdrawn": "emails",
  "email.send_countdown_changed": "emails",
  "email.system_email_changed": "emails",
};
