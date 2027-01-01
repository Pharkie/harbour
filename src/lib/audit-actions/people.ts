// The audit verbs `member.`, `saved_view.` (lib/audit-actions.ts): each verb, its label and
// its Activity kind. Client-safe.

import type { AuditKind } from "../audit-actions.js";

export const PEOPLE_AUDIT_ACTIONS = [
  "member.tier_changed",
  "member.tier_move_scheduled",
  "member.tier_move_cancelled",
  "member.tier_move_dropped",
  "member.role_changed",
  "member.profile_updated",
  /** A key added a profile or speaker photo (services/agent-uploads.ts). */
  "member.photo_added",
  "member.photo_replaced",
  "member.photo_removed",
  /** People → Add person made the record (`createMember`). */
  "member.created",
  /** A staff note added to a record (`addNote`). The detail never carries
   *  the note's words: they stay on the record, where deleting one deletes
   *  them. */
  "member.note_added",
  /** A staff note deleted from a record (`deleteNote`). No words, as above:
   *  a key's deletion quotes the note on its owner's card. */
  "member.note_deleted",
  /** A People view saved or deleted (services/saved-views.ts). Not a person:
   *  the view's name is the subject label. */
  "saved_view.saved",
  "saved_view.deleted",
  /** The record's Membership tab saved a status or renewal date by hand.
   *  Its own verb, because "who set this membership to Auto-renewal off" is
   *  asked of the record's history, and "Profile edited" would not answer it. */
  "member.membership_updated",
  /** The office turned a member's auto-renewal off for them, from the record
   *  (`turnOffAutoRenewalForMember`). The detail carries the reason and whether
   *  the member was emailed. */
  "member.autorenewal_turned_off",
  /** The same, refused by live Stripe: nothing changed and nobody was emailed.
   *  The detail carries the reason the office gave. */
  "member.autorenewal_not_turned_off",
  "member.email_changed",
  "member.merged",
  "member.deleted",
  /** An erasure finished but storage kept a person's files; names the folders. */
  "member.erase_files_left",
  /** An erasure left places or payments under the person's address in a name
   *  that is not theirs; names their ids, for somebody to check. */
  "member.erase_rows_left",
  "member.archived",
  "member.reinstated",
  /** An ARCHIVED person rejoined through the join flow and paid, which brought
   *  their record back (services/membership.ts → services/stripe.ts).
   *
   *  🛑 Its own verb, not `member.reinstated`: the webhook writes it with no
   *  actor, so as a reinstate it would read "by Unknown", like a colleague's
   *  action. The office needs to know the member did this, because their
   *  consents did NOT come back with the record. */
  "member.rejoined",
  "member.erasure_requested",
  "member.erasure_discharged",
  "member.2fa_reset",
  // API keys for AI agents (services/api-keys.ts). The tick a superadmin sets,
  // a key made, rolled, deleted or paused, a held request decided, and a limit tripped.
  "member.ai_access_changed",
  // An API key's held acts on one person (services/agent-member-changes.ts,
  // services/agent-membership-changes.ts), each run once its owner allowed it:
  // opted out of email, sent a note, a UKCP renewal queried. The same acts
  // signed in stay off the trail, as the record's own timeline holds them.
  "member.email_opted_out",
  "member.message_sent",
  "member.placement_retried",
  "member.placement_retry_queued",
  // Somebody opened the emailed link and confirmed their address
  // (docs/membership-tiers.md (d)); the actor is the member, because whoever held
  // the link acted as them.
  "member.email_verified",
  // Staff issued a reset link from the member record — emailed to the member, or
  // copied to the staff screen for a channel that isn't email. The copy is the
  // reason this is audited at all: it puts something that opens the account in
  // front of whoever is looking. The TOKEN is never in the detail (see
  // password-reset.ts) — the entry records the act, never the credential.
  "member.password_reset_link",
  /** A newsletter tick on the join form, proved, replaced an earlier
   *  unsubscribe (`setJoinMarketing`). The detail keeps the date of the old no. */
  "member.marketing_resubscribed",
] as const;
type PeopleAuditAction = (typeof PEOPLE_AUDIT_ACTIONS)[number];

export const PEOPLE_AUDIT_LABELS: Record<PeopleAuditAction, string> = {
  "member.tier_changed": "Tier changed",
  "member.tier_move_scheduled": "Tier change scheduled",
  "member.tier_move_cancelled": "Scheduled tier change cancelled",
  "member.tier_move_dropped": "Scheduled tier change dropped",
  "member.role_changed": "Staff role changed",
  "member.profile_updated": "Profile edited",
  "member.photo_added": "Added a photo",
  "member.photo_replaced": "Replaced a photo",
  "member.photo_removed": "Removed a photo",
  "member.created": "Person added",
  "member.note_added": "Staff note added",
  "member.note_deleted": "Staff note deleted",
  "saved_view.saved": "People view saved",
  "saved_view.deleted": "People view deleted",
  "member.membership_updated": "Membership edited",
  "member.autorenewal_turned_off": "Auto-renewal turned off",
  "member.autorenewal_not_turned_off": "Auto-renewal not turned off: Stripe refused",
  "member.email_changed": "Email changed",
  "member.merged": "Records merged",
  "member.deleted": "Member deleted",
  "member.erase_files_left": "Erased files left in storage",
  "member.erase_rows_left": "Erasure left rows to check",
  // Archived is a FILING state, not an erasure — the label must never say
  // deleted or removed, because an archived record still holds the person's
  // name, address and history and so does not answer an erasure request.
  "member.archived": "Member archived",
  "member.reinstated": "Member reinstated",
  // Names the route, not just the outcome — "reinstated" is the other entry a
  // few lines up and the office has to be able to tell them apart at a glance.
  "member.rejoined": "Rejoined online — record reinstated",
  // The REQUEST, not the erasure. Logging one archives the record immediately
  // and starts a one-month clock; it deletes nothing, and the label must not
  // suggest it did.
  "member.erasure_requested": "Erasure request logged",
  "member.erasure_discharged": "Erasure request discharged",
  "member.2fa_reset": "Two-factor reset",
  "member.ai_access_changed": "AI access changed",
  "member.email_opted_out": "Opted out of the Society's emails",
  "member.message_sent": "Emailed a person",
  "member.placement_retried": "Retried placing a person's address on the map",
  "member.placement_retry_queued": "Queued a retry of every address not placed on the map",
  "member.email_verified": "Email address confirmed",
  "member.password_reset_link": "Password reset link",
  "member.marketing_resubscribed": "Newsletter tick replaced an unsubscribe",
};

export const PEOPLE_AUDIT_KIND: Record<PeopleAuditAction, AuditKind> = {
  "member.tier_changed": "member_records",
  "member.tier_move_scheduled": "member_records",
  "member.tier_move_cancelled": "member_records",
  "member.tier_move_dropped": "member_records",
  "member.profile_updated": "member_records",
  "member.photo_added": "member_records",
  "member.photo_replaced": "member_records",
  "member.photo_removed": "member_records",
  "member.created": "member_records",
  "member.note_added": "member_records",
  "member.note_deleted": "member_records",
  "saved_view.saved": "member_records",
  "saved_view.deleted": "member_records",
  "member.membership_updated": "member_records",
  "member.autorenewal_turned_off": "member_records",
  "member.autorenewal_not_turned_off": "member_records",
  "member.email_changed": "member_records",
  "member.merged": "member_records",

  // What state a record is IN, including the two erasure steps: an erasure
  // request archives the record, and both are the answer to "why can I no
  // longer see this person in the list".
  "member.archived": "filing",
  "member.deleted": "filing",
  "member.erase_files_left": "filing",
  "member.erase_rows_left": "filing",
  "member.reinstated": "filing",
  "member.rejoined": "filing",
  "member.erasure_requested": "filing",
  "member.erasure_discharged": "filing",

  // Its own kind despite holding one verb. It is the single most consequential
  // change in the admin — it hands someone every member's data — and a reader
  // checking for privilege escalation should not have to know which other
  // category it was folded into.
  "member.role_changed": "staff_roles",
  // With the sign-in verbs: it is a fact about the account's identity, not
  // about the membership the application happens to belong to.
  "member.email_verified": "sign_ins",
  "member.password_reset_link": "passwords",
  "member.2fa_reset": "passwords",
  "member.ai_access_changed": "sign_ins",
  "member.placement_retried": "member_records",
  "member.placement_retry_queued": "member_records",
  "member.email_opted_out": "member_records",
  "member.message_sent": "member_records",
  "member.marketing_resubscribed": "member_records",
};
