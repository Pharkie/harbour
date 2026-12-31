// Every column that points at a person, and what the record export, the merge
// of duplicate people and the erase do with it. Decided here once; each of the
// three reads this map.
//
// tests/unit/member-links.test.ts derives the columns from the Drizzle schema
// (every foreign key to `members` or `memberships`) and fails on one missing
// here, so a new table cannot be forgotten by any of the three.
//
// `section` names the part of a person's record (services/member-export.ts)
// that carries the rows; tests/integration/member-export.integration.test.ts
// checks the record really has it. A column that is not the person's own data
// says why instead:
//   credential  a live secret or single-use link; never leaves the database
//   staff       who did an act of administration, or a staff member's own
//               workspace; the artefact is the Society's, not the person's
//   evidence    the Society's proof of its own conduct; it outlives the person
//   unverified  a signed-out proposal, possibly submitted by someone else
//   derived     Harbour's own working state, re-created on its next run
//
// `merge` is what happens to the merged record's rows (services/member-merge.ts),
// which is soft-deleted, so nothing cascades:
//   move        re-pointed to the survivor
//   [keys]      re-pointed, except where the survivor already holds a row with
//               the same key values: that copy is deleted and the survivor's
//               stands ([] = one row per person)
//   drop        deleted with the merged record (only `member_id` columns)
//   stay        left on the merged record
//   parent      follows the row it hangs off
//
// `kept` is a line in the erase dialog's "kept" list (services/member-erase.ts):
// the rows survive an erasure, anonymised, because the foreign key is
// `on delete set null`. The erase counts them from this map.

export type Merge = "move" | "drop" | "stay" | "parent" | readonly string[];
export type NotRecord = "credential" | "staff" | "evidence" | "derived" | "unverified";
export type Kept = { label: readonly [one: string, many: string]; reason: string };
export type MemberLink = { section: string; merge: Merge; kept?: Kept } | { not: NotRecord; merge: Merge };

const own = (section: string, merge: Merge, kept?: Kept): MemberLink => (kept ? { section, merge, kept } : { section, merge });
const not = (why: NotRecord, merge: Merge): MemberLink => ({ not: why, merge });

const COUNTED = "Counted, not identified";

/** `table.column` → its decision. The kept lines appear in the dialog in this order. */
export const MEMBER_LINKS: Record<string, MemberLink> = {
  // ── The person's own data ──────────────────────────────────────────────────
  "contributions.member_id": own("payments", "move", { label: ["payment", "payments"], reason: "We keep payment records for financial reporting." }),
  // The declaration goes with the gift it covers.
  "gift_aid_declarations.member_id": own("giftAidDeclarations", "move", { label: ["Gift Aid declaration", "Gift Aid declarations"], reason: "We keep the donor's name and home address as evidence for Gift Aid claims." }),
  "journal_authors.member_id": own("journalAuthorship", "move", { label: ["journal article, as author", "journal articles, as author"], reason: "Published authorship is a matter of record" }),
  // Their places at events and the CPD attendance on them.
  "event_tickets.member_id": own("events", "move", { label: ["event attendance, as a number in Reports", "event attendances, as a number in Reports"], reason: COUNTED }),
  // A recording bought follows its payment: the row names nobody, and a merge
  // keeps the survivor's access.
  "event_recording_tickets.member_id": own("payments", "move", { label: ["recording bought, as a number in Reports", "recordings bought, as a number in Reports"], reason: COUNTED }),
  "member_listing_usage_daily.member_id": own("directoryStatistics", "stay", { label: ["day of Find a therapist listing statistics, as a number in Reports", "days of Find a therapist listing statistics, as a number in Reports"], reason: COUNTED }),
  // Former sign-in addresses, and those Harbour put on the mailing list.
  "mailchimp_former_addresses.member_id": own("formerMailingListAddresses", "move"),
  "directory_enquiries.member_id": own("directoryEnquiries", "move", { label: ["Find a therapist enquiry, as a number in Reports", "Find a therapist enquiries, as a number in Reports"], reason: COUNTED }),

  // A merged record cannot sign in, so its staff roles go with it rather than
  // stay on a deleted row; the survivor keeps its own and gains none (a role is
  // a superadmin's grant, not something a merge hands over).
  "member_roles.member_id": own("person", "drop"),
  // The membership goes with the person, unless the survivor holds a current
  // one: then the merged record's are dropped first (services/member-merge.ts).
  // The years held under either record are one person's, so they move too.
  "memberships.member_id": own("memberships", "move"),
  "membership_periods.member_id": own("membershipHistory", "move"),
  "membership_tier_changes.member_id": own("tierChanges", "move"),
  // A proposed name is not the member's name until that checkout pays.
  // It expires with its cart or is consumed at first activation.
  "pending_join_names.membership_id": not("unverified", "parent"),
  "membership_tier_changes.membership_id": own("tierChanges", "parent"),
  "member_renewal_checks.member_id": own("renewalChecks", "stay"),
  "event_organisers.member_id": own("eventsOrganised", ["event_id"]),
  "event_people.member_id": own("eventsSpokenAt", ["event_id"]),
  "event_proposals.member_id": own("proposals", "move"),
  "event_proposals.guest_record_id": own("proposals", "move"),
  "event_waiting_list.member_id": own("placeEmailRequests", ["event_id"]),
  "cpd_certificate_numbers.member_id": own("cpdCertificates", ["event_id"]),
  "member_notes.member_id": own("officeNotes", "move"),
  // An import dedupes on (member, external_ref); a row with none never collides.
  "member_communications.member_id": own("communications", ["external_ref"]),
  "email_recipients.member_id": own("campaignEmails", "move", { label: ["campaign email, as a number in Emails", "campaign emails, as a number in Emails"], reason: COUNTED }),
  // A row is an opt-out, so this keeps every refusal either record made.
  "member_email_prefs.member_id": own("emailCategoryOptOuts", ["category"]),
  // The survivor's listing keeps its own practice addresses.
  "member_work_locations.member_id": own("workLocations", "stay"),
  "member_affiliations.member_id": own("affiliations", ["institution_id", "kind"]),
  "committee_appointments.member_id": own("committeeAppointments", "move", {
    label: ["committee appointment", "committee appointments"],
    reason: "The post and its dates are kept, without their name",
  }),
  // The annual renewal: CPD, supervision and the officer's decisions hang off it.
  "accreditation_submissions.member_id": own("accreditationRenewals", ["year"]),
  // The sign-offs this person gave on another member's supervision hours.
  "supervision_arrangements.confirmed_by_member_id": own("supervisionConfirmationsGiven", "move", {
    label: ["supervision confirmation given", "supervision confirmations given"],
    reason: "Part of another member’s UKCP evidence",
  }),
  "journal_issue_editors.member_id": own("journalIssuesEdited", "move", {
    label: ["journal issue, as editor", "journal issues, as editor"],
    reason: "Published editorship is a matter of record",
  }),
  "archive_reviews.reviewer_id": own("archiveReviews", "move", {
    label: ["Archive Checker review", "Archive Checker reviews"],
    reason: "The journal’s record of which articles were checked, under the reviewer’s name",
  }),
  // Whether they were asked, never what they said: the answers hold no member id.
  "equality_prompts.member_id": own("equalityMonitoring", ["cycle"]),
  "member_onboarding.member_id": own("onboarding", []),

  // ── Credentials ────────────────────────────────────────────────────────────
  "auth_credentials.member_id": not("credential", "drop"),
  "sessions.member_id": not("credential", "drop"),
  "password_reset_tokens.member_id": not("credential", "drop"),
  "member_two_factor.member_id": not("credential", "drop"),
  "two_factor_backup_codes.member_id": not("credential", "drop"),
  "login_challenges.member_id": not("credential", "drop"),
  // An API key is a credential like a session (services/api-keys.ts).
  "api_keys.member_id": not("credential", "drop"),
  // A new sign-in email waiting to be confirmed: a single-use link.
  "email_change_requests.member_id": not("credential", "drop"),
  "oauth_codes.member_id": not("credential", "drop"),
  "oauth_tokens.member_id": not("credential", "drop"),
  // A pending "add this proposal to my membership" link: the person's, whichever id.
  "event_proposal_claims.member_id": not("credential", "move"),

  // ── The Society's evidence ─────────────────────────────────────────────────
  // The audit trail says what happened as it happened; `member.merged` links the ids.
  "audit_log.actor_id": not("evidence", "stay"),
  "audit_log.subject_id": not("evidence", "stay"),
  "erasure_requests.member_id": not("evidence", "move"),
  "erasure_requests.logged_by": not("evidence", "move"),
  // Which record a merged duplicate went into; erasing that person follows it
  // (services/member-erase.ts). A later merge leaves it, so a chain stays whole.
  "members.merged_into_id": not("evidence", "stay"),

  // ── Staff attribution and workspace ────────────────────────────────────────
  // A scheduled call sends in `scheduled_by`'s name and checks their access
  // when it fires, so the survivor takes the attribution.
  "members.archived_by": not("staff", "move"),
  // Who confirmed a speaker photo came from the profile; the Activity line is the durable record.
  "members.speaker_photo_permission_by": not("evidence", "stay"),
  "memberships.introductory_approved_by": not("staff", "move"),
  "membership_tier_changes.actor_id": not("staff", "move"),
  "accreditation_reviews.officer_id": not("staff", "move"),
  "accreditation_admin_items.author_id": not("staff", "move"),
  // Event feedback (services/event-feedback.ts). Who has answered is the
  // once-each rule's working state; the merged record's answer counts for the
  // survivor. A named or hidden answer's writer is the Society's record of
  // feedback on its own event: erasure leaves the answer with no name
  // (`on delete set null`), as a fully anonymous one always is.
  "event_feedback_respondents.member_id": not("derived", ["event_id"]),
  "event_feedback_responses.member_id": not("evidence", "move"),
  "event_proposals.decided_by": not("staff", "move"),
  "event_proposal_calls.scheduled_by": not("staff", "move"),
  "event_messages.sent_by": not("staff", "move"),
  "journal_issue_calls.scheduled_by": not("staff", "move"),
  "journal_archive_builds.requested_by": not("staff", "move"),
  "journal_issue_builds.requested_by": not("staff", "move"),
  "email_campaigns.scheduled_by": not("staff", "move"),
  "email_campaign_templates.created_by": not("staff", "move"),
  "system_email_overrides.updated_by": not("staff", "move"),
  "extension_settings.updated_by": not("staff", "move"),
  "site_pages.published_by": not("staff", "move"),
  "site_pages.updated_by": not("staff", "move"),
  "site_page_versions.published_by": not("staff", "move"),
  "site_files.uploaded_by": not("staff", "move"),
  "site_files_bin.deleted_by": not("staff", "move"),
  "content_links.marked_by": not("staff", "move"),
  "saved_views.owner_id": not("staff", "move"),
  // Tied to the merged record's staff role, which the survivor does not inherit.
  "staff_notification_prefs.member_id": not("staff", "stay"),
  // The AI access tick, likewise tied to the staff role.
  "ai_access.member_id": not("staff", "stay"),
  "ai_access.granted_by": not("staff", "move"),
  // Who paused a key: the pausing superadmin's, carried to the survivor.
  "api_keys.paused_by": not("staff", "move"),
  // The record of what agents changed (services/agent-record.ts): whose key it
  // was and who pressed Undo stay with the staff record; the person a change
  // acted on is cleared of values by the erase (`eraseFromAgentRecord`) and
  // carried to the survivor of a merge.
  "agent_changes.owner_id": not("staff", "move"),
  "agent_changes.undone_by": not("staff", "move"),
  "agent_changes.subject_id": not("evidence", "move"),
  "agent_changes_seen.member_id": not("staff", "drop"),

  // ── Derived ────────────────────────────────────────────────────────────────
  "member_website_checks.member_id": not("derived", "stay"),
};

/** `table.column` split, for the merge and the erase, which address them by name. */
export const splitRef = (ref: string): [table: string, column: string] => {
  const [table, column] = ref.split(".");
  return [table!, column!];
};
