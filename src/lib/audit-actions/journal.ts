// The audit verbs `journal.` (lib/audit-actions.ts): each verb, its label and
// its Activity kind. Client-safe.

import type { AuditKind } from "../audit-actions.js";

export const JOURNAL_AUDIT_ACTIONS = [
  // A whole issue published into Harbour from the pipeline's output folder (see
  // services/journal-import.ts).
  "journal.issue_imported",
  // The author register (services/journal-authors.ts). A rename moves the
  // identity key every importer looks the author up under, and a merge takes a
  // row out from under articles that are already published, so both are recorded
  // with the keys involved.
  "journal.author_renamed",
  "journal.author_merged",
  "journal.author_deleted",
  // Publishing an issue from the browser (docs/journal-pipeline-server.md).
  // Three actions, not one: starting is a decision worth recording even when
  // the build is later abandoned, and discarding says why an issue that was
  // begun never appeared.
  "journal.issue.build.start",
  "journal.issue.build.publish",
  "journal.issue.build.discard",
  "journal.article.superseded",
  // One thing corrected, the web text left alone (services/article-corrections.ts).
  "journal.article.pdf_replaced",
  "journal.article.pdf_unconfirmed",
  "journal.article.pages_changed",
  "journal.article.reference_kind_changed",
  // The journal's call timeline, and the calls it drafts. Filed under journal
  // rather than settings because a journal admin may change the first and the
  // daily job writes the second — the kind follows who acts, not which screen.
  "journal.call_defaults_changed",
  "journal.call_scheduled",
  "journal.call_removed",
  "journal.call_rescheduled",
  /** An issue's submissions deadline moved with an API key, which moves its
   *  unsent calls (services/agent-changes.ts). */
  "journal.submissions_close_changed",
  // An API key's held article change (services/agent-journal-changes.ts), run
  // once its owner allowed it. The same save signed in stays off the trail.
  "journal.article_added",
  "journal.article_changed",
  // Phase 3b's held journal writes through a key (services/agent-journal-
  // articles.ts, agent-journal-issues.ts), each article or issue on its own row.
  "journal.article_deleted",
  "journal.issue_added",
  "journal.issue_changed",
  "journal.issue_reordered",
  "journal.issue_deleted",
] as const;
type JournalAuditAction = (typeof JOURNAL_AUDIT_ACTIONS)[number];

export const JOURNAL_AUDIT_LABELS: Record<JournalAuditAction, string> = {
  "journal.issue_imported": "Imported a journal issue",
  "journal.author_renamed": "Renamed a journal author",
  "journal.author_merged": "Merged two journal authors",
  "journal.author_deleted": "Deleted a journal author",
  "journal.issue.build.start": "Started publishing an issue",
  "journal.issue.build.publish": "Published an issue",
  "journal.issue.build.discard": "Discarded an issue in progress",
  "journal.article.superseded": "Replaced an article from a corrected PDF",
  "journal.article.pdf_replaced": "Replaced an article's PDF",
  "journal.article.pdf_unconfirmed": "Tried to replace an article's PDF",
  "journal.article.pages_changed": "Changed an article's page numbers",
  "journal.article.reference_kind_changed": "Changed a reference's kind",
  "journal.call_defaults_changed": "Changed what a new issue's calls start as",
  "journal.call_scheduled": "Scheduled a call for contributions",
  "journal.call_removed": "Removed a call for contributions",
  "journal.call_rescheduled": "Changed a scheduled journal email",
  "journal.submissions_close_changed": "Changed when an issue's submissions close",
  "journal.article_added": "Added a journal article",
  "journal.article_changed": "Changed a journal article",
  "journal.article_deleted": "Deleted a journal article",
  "journal.issue_added": "Added a journal issue",
  "journal.issue_changed": "Changed a journal issue",
  "journal.issue_reordered": "Changed an issue's running order",
  "journal.issue_deleted": "Deleted a journal issue",
};

export const JOURNAL_AUDIT_KIND: Record<JournalAuditAction, AuditKind> = {

  "journal.issue_imported": "journal",
  "journal.author_renamed": "journal",
  "journal.author_merged": "journal",
  "journal.author_deleted": "journal",
  "journal.issue.build.start": "journal",
  "journal.issue.build.publish": "journal",
  "journal.issue.build.discard": "journal",
  "journal.article.superseded": "journal",
  "journal.article.pdf_replaced": "journal",
  "journal.article.pdf_unconfirmed": "journal",
  "journal.article.pages_changed": "journal",
  "journal.article.reference_kind_changed": "journal",
  "journal.call_defaults_changed": "journal",
  "journal.call_scheduled": "journal",
  "journal.call_removed": "journal",
  "journal.call_rescheduled": "journal",
  "journal.submissions_close_changed": "journal",
  "journal.article_added": "journal",
  "journal.article_changed": "journal",
  "journal.article_deleted": "journal",
  "journal.issue_added": "journal",
  "journal.issue_changed": "journal",
  "journal.issue_reordered": "journal",
  "journal.issue_deleted": "journal",
};
