// The audit verbs `committee.`, `institution.` (lib/audit-actions.ts): each verb, its label and
// its Activity kind. Client-safe.

import type { AuditKind } from "../audit-actions.js";

export const ORGANISATION_AUDIT_ACTIONS = [
  // People → Committee and People → Institutions, People at Edit since 2 Nov
  // 2026. An executive post may bring a free event place (`isOnExco`, per the Events setting), so who
  // appointed whom, and when it ended, is on the trail. An appointment's
  // subject is the person; a post's or an institution's, its name.
  "committee.post_added",
  "committee.post_changed",
  "committee.post_deleted",
  "committee.appointed",
  "committee.appointment_changed",
  "committee.appointment_ended",
  "institution.added",
  "institution.changed",
  "institution.deleted",
] as const;
type OrganisationAuditAction = (typeof ORGANISATION_AUDIT_ACTIONS)[number];

export const ORGANISATION_AUDIT_LABELS: Record<OrganisationAuditAction, string> = {
  "committee.post_added": "Committee post added",
  "committee.post_changed": "Committee post changed",
  "committee.post_deleted": "Committee post deleted",
  "committee.appointed": "Appointed to the committee",
  "committee.appointment_changed": "Committee appointment changed",
  "committee.appointment_ended": "Committee appointment ended",
  "institution.added": "Institution added",
  "institution.changed": "Institution changed",
  "institution.deleted": "Institution deleted",
};

export const ORGANISATION_AUDIT_KIND: Record<OrganisationAuditAction, AuditKind> = {
  "committee.post_added": "member_records",
  "committee.post_changed": "member_records",
  "committee.post_deleted": "member_records",
  "committee.appointed": "member_records",
  "committee.appointment_changed": "member_records",
  "committee.appointment_ended": "member_records",
  "institution.added": "member_records",
  "institution.changed": "member_records",
  "institution.deleted": "member_records",
};
