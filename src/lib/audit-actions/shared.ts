// The audit verbs `api_key.`, `auth.`, `export.`, `extension.` (lib/audit-actions.ts): each verb, its label and
// its Activity kind. Client-safe.

import type { AuditKind } from "../audit-actions.js";
import { NEWSLETTER } from "../modules.js";

export const SHARED_AUDIT_ACTIONS = [
  "api_key.created",
  "api_key.deleted",
  "api_key.rolled",
  "api_key.permissions_changed",
  "api_key.paused",
  "api_key.resumed",
  "api_key.all_paused",
  "api_key.all_resumed",
  "api_key.hold_released",
  "api_key.hold_refused",
  "api_key.limit_tripped",
  "api_key.route_refused",
  "export.people",
  "export.segment",
  "export.report",
  // One event's attendee list as a CSV. Its own verb, not `export.people`: the
  // question asked of it is "who took the list for the conference", which needs
  // the event named. Under `exports`, not `events`, because the reader is looking
  // for personal data that left Harbour.
  "export.event_attendees",
  "export.event_catering",
  // One event's call-for-proposals as a CSV (docs/conference-proposals.md):
  // every proposal with every answer, so names, emails and biographies. Under
  // `exports` for the attendee list's reason.
  "export.event_proposals",
  "export.event_feedback",
  // The money list as a CSV (services/donations.ts): who paid what, by name
  // and email. And one campaign's recipients (services/campaigns.ts).
  "export.payments",
  "export.campaign_recipients",
  // The newsletter postal list (services/postal-list.ts): the name
  // and home address of every active member, for the mailing house.
  "export.postal_list",
  // HMRC's Gift Aid donations schedule (services/gift-aid.ts): the name and home
  // address of every donor a claim covers.
  "export.gift_aid_schedule",
  // The whole membership in one file. Superadmin only, and the biggest single
  // disclosure Harbour can make — see services/portable-export.ts.
  "export.database",
  // The journal catalogue, and the manifest naming every galley on the server.
  // Superadmin, beside the membership export under Settings → Export data —
  // see services/journal-export.ts.
  "export.journal",
  "export.website",
  // A password was set or replaced: by the member from Account, or by a reset
  // link. The credential that signs in as a member matters more than their tier,
  // so it is trailed too.
  //
  // The NEW password is never in `detail` and neither is a hash: the entry
  // records that a change happened, by whom, when, and by which route.
  "auth.password_set",
  // Add-ons (Settings → Add-ons). Turning one on starts sending member data to an
  // outside company, and its credentials can be set from the browser, so both
  // belong in the trail beside the site-offline pair. Named as the event, not the
  // setting, like site_taken_offline.
  //
  // 🛑 The entry names WHICH credentials changed and NEVER their values: the store
  // exists so a key cannot be read back, and the trail is exportable.
  "extension.credentials_changed",
  "extension.turned_on",
  "extension.turned_off",
  "extension.bulk_archive_confirmed",
  // STAFF sign-ins only, successful and failed. Members' sign-ins would bury
  // every other entry; a staff session reaches the whole membership, so who
  // opened one and when is a privileged fact.
  //
  // A failure names the ADDRESS TRIED, and only when it belongs to a staff
  // account; otherwise a typo'd login would write an arbitrary
  // attacker-supplied string into the audit trail.
  "auth.staff_signed_in",
  "auth.staff_sign_in_failed",
  // The password step of a 2FA sign-in. Its own action so that
  // `auth.staff_signed_in` always means a session was issued.
  "auth.staff_2fa_pending",
  "auth.staff_2fa_failed",
  // A wrong code from someone already signed in, asked again before making,
  // rolling or widening an API key or turning two-factor off.
  "auth.2fa_step_up_failed",
] as const;
type SharedAuditAction = (typeof SHARED_AUDIT_ACTIONS)[number];

export const SHARED_AUDIT_LABELS: Record<SharedAuditAction, string> = {
  "api_key.created": "API key created",
  "api_key.deleted": "API key deleted",
  "api_key.rolled": "API key rolled",
  "api_key.permissions_changed": "API key permissions changed",
  "api_key.paused": "API key paused",
  "api_key.resumed": "API key resumed",
  "api_key.all_paused": "All API keys paused",
  "api_key.all_resumed": "All API keys resumed",
  "api_key.hold_released": "Held API request allowed",
  "api_key.hold_refused": "Held API request refused",
  "api_key.limit_tripped": "API key limit reached",
  "api_key.route_refused": "API key refused",
  "export.people": "Exported people",
  "export.segment": "Exported a segment",
  // Names the LIST, not the event: the event is the entry's subject and is
  // rendered beside the label, so "Exported the attendees for X for X" is what
  // the other spelling would read as.
  "export.event_attendees": "Exported an event's attendee list",
  "export.event_catering": "Exported an event's catering list",
  "export.event_proposals": "Exported an event's proposals",
  "export.event_feedback": "Exported an event's feedback",
  "export.payments": "Exported payments",
  "export.campaign_recipients": "Exported a campaign's recipients",
  "export.postal_list": `Exported the ${NEWSLETTER.name} postal list`,
  "export.gift_aid_schedule": "Exported a Gift Aid schedule",
  "export.database": "Exported the whole membership database",
  "export.journal": "Exported the journal archive",
  "export.report": "Exported a report",
  "export.website": "Exported the website",
  "auth.password_set": "Password set",
  "extension.credentials_changed": "Add-on credentials changed",
  "extension.turned_on": "Add-on turned on",
  "extension.turned_off": "Add-on turned off",
  "extension.bulk_archive_confirmed": "Mailchimp archiving confirmed",
  "auth.staff_signed_in": "Staff signed in",
  "auth.staff_sign_in_failed": "Staff sign-in failed",
  "auth.staff_2fa_pending": "Staff password accepted, awaiting 2FA",
  "auth.staff_2fa_failed": "Staff 2FA code rejected",
  "auth.2fa_step_up_failed": "Two-factor code rejected",
};

export const SHARED_AUDIT_KIND: Record<SharedAuditAction, AuditKind> = {

  // The credential that signs in AS somebody, whoever changed it and by which
  // route. Separate from sign-ins: these are changes, those are attempts.
  "auth.password_set": "passwords",
  "api_key.created": "sign_ins",
  "api_key.deleted": "sign_ins",
  "api_key.rolled": "sign_ins",
  "api_key.permissions_changed": "sign_ins",
  "api_key.paused": "sign_ins",
  "api_key.resumed": "sign_ins",
  "api_key.all_paused": "sign_ins",
  "api_key.all_resumed": "sign_ins",
  "api_key.hold_released": "sign_ins",
  "api_key.hold_refused": "sign_ins",
  "api_key.limit_tripped": "sign_ins",
  "api_key.route_refused": "sign_ins",

  "auth.staff_signed_in": "sign_ins",
  "auth.staff_sign_in_failed": "sign_ins",
  "auth.staff_2fa_pending": "sign_ins",
  "auth.staff_2fa_failed": "sign_ins",
  "auth.2fa_step_up_failed": "sign_ins",

  "export.people": "exports",
  "export.segment": "exports",
  "export.report": "exports",
  "export.event_attendees": "exports",
  "export.event_catering": "exports",
  "export.event_proposals": "exports",
  "export.event_feedback": "exports",
  "export.payments": "exports",
  "export.campaign_recipients": "exports",
  "export.postal_list": "exports",
  "export.gift_aid_schedule": "exports",
  "export.database": "exports",
  "export.journal": "exports",
  "export.website": "exports",
  "extension.turned_on": "add_ons",
  "extension.turned_off": "add_ons",
  "extension.bulk_archive_confirmed": "add_ons",
  "extension.credentials_changed": "add_ons",
};
