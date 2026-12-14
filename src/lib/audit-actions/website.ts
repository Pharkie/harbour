// The audit verbs `website.` (lib/audit-actions.ts): each verb, its label and
// its Activity kind. Client-safe.

import type { AuditKind } from "../audit-actions.js";

export const WEBSITE_AUDIT_ACTIONS = [
  // The public site's own words. Saving a draft is NOT audited: a draft is
  // private working state and logging every keystroke-save would bury the two
  // entries that matter. Publishing is what changes what the world reads.
  "website.page_created",
  // A draft page's words changed with an API key (services/agent-drafts.ts):
  // a person's own draft saves stay off the trail, as above.
  "website.page_draft_changed",
  "website.page_published",
  "website.page_unpublished",
  "website.sections_offline_changed",
  "website.site_taken_offline",
  "website.link_check_started",
  "website.link_marked",
  "website.site_put_back",
  "website.site_signed_in_only",
  "website.page_deleted",
  "website.page_moved",
  // An old address stopped forwarding: a visitor following it now gets "not
  // found", so it is on the trail whoever removed it.
  "website.redirect_deleted",
  // The top menu. Audited where saving a page's DRAFT is not, and for the same
  // reason publishing is: this is a change to what every visitor sees on every
  // page, and the entry carries the whole menu as it now reads — "changed the
  // menu" and nothing else cannot answer the question anybody asks it.
  "website.menu_changed",
  // The rest of the navigation: both section rails and the footer. Separate from
  // `menu_changed` because they answer different questions: one is "who changed
  // the header", the other "where did the Constitution go".
  "website.navigation_changed",
  // Nothing writes it (the footer is one list, changed through
  // `navigation_changed`); kept so older Activity rows still read.
  "website.footer_changed",
  // One library, so one pair. `image_*` and `document_*` are kept because
  // entries carrying them are already in the log and an audit trail that stops
  // being able to name its own history is worse than a long list.
  "website.file_uploaded",
  // Into the bin (services/site-file-bin.ts); restored from it; and deleted
  // for good, from the bin by a person or 30 days on.
  "website.file_deleted",
  "website.file_restored",
  "website.file_purged",
  // Alt text. Logged because it is the one library change a section OTHER than
  // Website can make (site-media.ts describePicture), and it writes text onto a
  // public page.
  "website.file_described",
  "website.folder_created",
  "website.folder_deleted",
  // A file renamed, described, dated or moved, and a folder renamed or moved,
  // with an API key. A person's own stay off the trail, as a draft save does;
  // everything an agent writes is audited.
  "website.file_changed",
  "website.folder_changed",
  // Who may OPEN a folder's files. Audited where a rename is not: a rename
  // shows on the page next time anybody looks, while this decides whether
  // thirteen years of the members' magazine is public and shows nothing at all.
  "website.folder_members_only_on",
  "website.folder_members_only_off",
  "website.document_uploaded",
  "website.image_uploaded",
  "website.image_deleted",
  "website.document_deleted",
] as const;
type WebsiteAuditAction = (typeof WEBSITE_AUDIT_ACTIONS)[number];

export const WEBSITE_AUDIT_LABELS: Record<WebsiteAuditAction, string> = {
  "website.page_created": "Created a page",
  "website.page_draft_changed": "Changed a draft page",
  "website.page_published": "Published a page",
  "website.page_unpublished": "Took a page off the site",
  // The biggest thing anyone can do from Harbour without a developer: it takes
  // a whole section of the public site down. "Who did that, and when" is the
  // first question, so it is audited whatever the outcome.
  "website.sections_offline_changed": "Changed which sections of the site are online",
  // Named as the event, not as the setting: somebody reading the trail after a
  // bad afternoon wants to see WHEN THE SITE WENT DARK, not "site_offline: true".
  "website.site_taken_offline": "Took the whole public site offline",
  "website.link_check_started": "Started a broken-link check",
  "website.link_marked": "Marked a link on the broken-links report",
  "website.site_put_back": "Put the whole public site back online",
  "website.site_signed_in_only": "Made the whole site signed-in only",
  "website.page_deleted": "Deleted a page",
  "website.page_moved": "Changed a page's address",
  "website.redirect_deleted": "Stopped an old address forwarding",
  "website.menu_changed": "Changed the site's top menu",
  "website.navigation_changed": "Changed the site's navigation",
  "website.footer_changed": "Changed the site's footer",
  "website.file_uploaded": "Added a file",
  "website.file_deleted": "Deleted a file",
  "website.file_restored": "Restored a file from the bin",
  "website.file_purged": "Deleted a file for good",
  "website.file_described": "Described an image",
  "website.folder_created": "Made a folder",
  "website.folder_deleted": "Deleted a folder",
  "website.file_changed": "Changed a file",
  "website.folder_changed": "Renamed or moved a folder",
  "website.folder_members_only_on": "Made a folder members-only",
  "website.folder_members_only_off": "Opened a folder to everyone",
  "website.document_uploaded": "Published a document",
  "website.image_uploaded": "Added an image",
  "website.image_deleted": "Deleted an image",
  "website.document_deleted": "Deleted a document",
};

export const WEBSITE_AUDIT_KIND: Record<WebsiteAuditAction, AuditKind> = {

  "website.page_created": "website",
  "website.page_draft_changed": "website",
  "website.page_published": "website",
  "website.page_unpublished": "website",
  "website.page_deleted": "website",
  "website.page_moved": "website",
  "website.redirect_deleted": "website",
  "website.menu_changed": "website",
  "website.navigation_changed": "website",
  "website.footer_changed": "website",
  "website.sections_offline_changed": "website",
  "website.site_taken_offline": "website",
  "website.link_check_started": "website",
  "website.link_marked": "website",
  "website.site_put_back": "website",
  "website.site_signed_in_only": "website",
  "website.file_uploaded": "website",
  "website.file_deleted": "website",
  "website.file_restored": "website",
  "website.file_purged": "website",
  "website.file_described": "website",
  "website.folder_created": "website",
  "website.folder_deleted": "website",
  "website.file_changed": "website",
  "website.folder_changed": "website",
  "website.folder_members_only_on": "website",
  "website.folder_members_only_off": "website",
  "website.document_uploaded": "website",
  "website.document_deleted": "website",
  "website.image_uploaded": "website",
  "website.image_deleted": "website",
};
