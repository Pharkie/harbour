// The audit trail's vocabulary: the verbs, their labels, and the kinds the
// Activity rail filters by.
//
// 🛑 Client-safe, which is why it lives here and not in services/audit.ts: the
// admin island filters Activity by kind, and `src/admin/**` cannot import
// `src/services/**` (src/admin/CLAUDE.md). services/audit.ts re-exports it for
// server-side callers.
//
// 🛑 ONE FILE PER AREA (lib/audit-actions/<area>.ts, by the verb's prefix): a
// builder adds its area's verbs, labels and kinds to its own file only. The
// tables here are their spreads; tests/unit/audit-kinds.test.ts fails on a verb
// two files both declare.

import { EMAILS_AUDIT_ACTIONS, EMAILS_AUDIT_KIND, EMAILS_AUDIT_LABELS } from "./audit-actions/emails.js";
import { EVENTS_AUDIT_ACTIONS, EVENTS_AUDIT_KIND, EVENTS_AUDIT_LABELS } from "./audit-actions/events.js";
import { JOURNAL_AUDIT_ACTIONS, JOURNAL_AUDIT_KIND, JOURNAL_AUDIT_LABELS } from "./audit-actions/journal.js";
import { MEMBERSHIP_AUDIT_ACTIONS, MEMBERSHIP_AUDIT_KIND, MEMBERSHIP_AUDIT_LABELS } from "./audit-actions/membership.js";
import { ORGANISATION_AUDIT_ACTIONS, ORGANISATION_AUDIT_KIND, ORGANISATION_AUDIT_LABELS } from "./audit-actions/organisation.js";
import { PEOPLE_AUDIT_ACTIONS, PEOPLE_AUDIT_KIND, PEOPLE_AUDIT_LABELS } from "./audit-actions/people.js";
import { SHARED_AUDIT_ACTIONS, SHARED_AUDIT_KIND, SHARED_AUDIT_LABELS } from "./audit-actions/shared.js";
import { WEBSITE_AUDIT_ACTIONS, WEBSITE_AUDIT_KIND, WEBSITE_AUDIT_LABELS } from "./audit-actions/website.js";

/**
 * The verbs. A closed union so a typo can't create a category nobody ever finds:
 * the Settings view filters on these, and `member.tier_changed` vs
 * `member.tier-changed` would silently split the history in two.
 */
export const AUDIT_ACTIONS = [
  ...PEOPLE_AUDIT_ACTIONS,
  ...MEMBERSHIP_AUDIT_ACTIONS,
  ...EVENTS_AUDIT_ACTIONS,
  ...WEBSITE_AUDIT_ACTIONS,
  ...JOURNAL_AUDIT_ACTIONS,
  ...EMAILS_AUDIT_ACTIONS,
  ...ORGANISATION_AUDIT_ACTIONS,
  ...SHARED_AUDIT_ACTIONS,
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** What one entry reads as: its verb's label, except where the detail says the
 *  verb happened another way. */
export function auditLabel(action: string, detail?: Record<string, unknown> | null): string {
  if (action === "member.rejoined" && detail?.via === "wp-import") return "Renewed in WordPress — record reinstated";
  return AUDIT_LABELS[action as AuditAction] ?? action;
}

export const AUDIT_LABELS: Record<AuditAction, string> = {
  ...PEOPLE_AUDIT_LABELS,
  ...MEMBERSHIP_AUDIT_LABELS,
  ...EVENTS_AUDIT_LABELS,
  ...WEBSITE_AUDIT_LABELS,
  ...JOURNAL_AUDIT_LABELS,
  ...EMAILS_AUDIT_LABELS,
  ...ORGANISATION_AUDIT_LABELS,
  ...SHARED_AUDIT_LABELS,
};

/**
 * The KINDS the Activity rail filters by.
 *
 * One filter per verb would be longer than the list it filters, and the reader
 * arriving after an incident is looking for exports, or who signed in, or what
 * happened to a member's record, not `website.folder_created`.
 *
 * 🛑 NOT the prefix before the dot. `member.*` alone spans a tier change, an
 * archive and a password reset link, three different questions; and
 * `membership.lapsed` files a record just as `member.archived` does. The
 * grouping is by the question asked, so the mapping is written out per action.
 */
export const AUDIT_KINDS = [
  "member_records",
  "filing",
  "staff_roles",
  "passwords",
  "sign_ins",
  "exports",
  "website",
  "journal",
  "events",
  "payments",
  "emails",
  "add_ons",
] as const;
export type AuditKind = (typeof AUDIT_KINDS)[number];

export const AUDIT_KIND_LABELS: Record<AuditKind, string> = {
  member_records: "Member records",
  // The same word People's own facet uses for the axis (archived / active /
  // deleted), so the two screens name one idea once.
  filing: "Filing",
  staff_roles: "Staff roles",
  passwords: "Passwords",
  sign_ins: "Sign-ins",
  exports: "Exports",
  website: "Website",
  journal: "Journal",
  // As the admin's own section is named.
  events: "Events",
  payments: "Payments",
  // As the admin's own section is named.
  emails: "Emails",
  // As Settings names the section.
  add_ons: "Add-ons",
};

/**
 * Every action's kind. A total Record, so adding a verb to AUDIT_ACTIONS without
 * placing it here fails the typecheck rather than quietly dropping the new
 * entries out of every filtered view.
 */
export const AUDIT_ACTION_KIND: Record<AuditAction, AuditKind> = {
  ...PEOPLE_AUDIT_KIND,
  ...MEMBERSHIP_AUDIT_KIND,
  ...EVENTS_AUDIT_KIND,
  ...WEBSITE_AUDIT_KIND,
  ...JOURNAL_AUDIT_KIND,
  ...EMAILS_AUDIT_KIND,
  ...ORGANISATION_AUDIT_KIND,
  ...SHARED_AUDIT_KIND,
};

/** The actions a set of kinds covers — the `action IN (…)` list behind the rail. */
export function actionsForKinds(kinds: readonly AuditKind[]): AuditAction[] {
  const wanted = new Set<string>(kinds);
  return AUDIT_ACTIONS.filter((a) => wanted.has(AUDIT_ACTION_KIND[a]));
}

/** Narrow an untrusted query-string value. Unknown kinds are dropped rather than
 *  rejected: a stale bookmark should show the unfiltered page, not an error. */
export const isAuditKind = (v: string): v is AuditKind => (AUDIT_KINDS as readonly string[]).includes(v);

/** How many entries one page of the Activity trail holds. Shared so the client's
 *  "1–25 OF N" and the server's OFFSET can't disagree; the same 25 People and
 *  Articles page at. */
export const AUDIT_PAGE_SIZE = 25;
