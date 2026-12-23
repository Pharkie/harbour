// Journal's tools (services/mcp-journal.ts): the route each call is screened
// as, and how the key's route table treats it (lib/api-key-routes.ts).
// Client-safe.

import { aloneOf, type KeyHold, type KeyRouteEntry, type McpToolRoute } from "../api-key-rules.js";

/** Set by `change_issue`'s handler from the issue, never by the agent: the
 *  issue has a published date now or after, or one of its articles is on the
 *  site, so the change is Harbour's alone. */
export const ISSUE_LIVE_FLAG = "issue_live";
/** Set by `change_article`'s handler from the article, never by the agent:
 *  the article is on the site, or is given a published date (now or after),
 *  or its save deposits its DOI with Crossref, so the change is Harbour's alone. */
export const ARTICLE_LIVE_FLAG = "article_live";
/** Set by `bulk_update_articles`' handler from the articles, never by the
 *  agent: one of them is on the site, or would be after, so the change is Harbour's alone. */
export const ARTICLES_LIVE_FLAG = "articles_live";
/** What `change_issue` does (services/agent-journal-issues.ts). */
export const ISSUE_ACTIONS = ["create", "edit", "reorder", "delete"] as const;
/** What `issue_calls` does (services/agent-journal-issues.ts). */
export const ISSUE_CALL_ACTIONS = ["add", "change", "remove"] as const;
/** What `merge_authors` does (services/agent-journal-authors.ts). */
export const AUTHOR_ACTIONS = ["merge", "delete"] as const;
// Deleting an issue can't be undone; anything else is Harbour's alone once it is live.
const ISSUE_CHANGE: KeyHold = {
  hold: "alone",
  what: "delete a journal issue",
  risk: 3,
  where: "Journal, on the issue",
  when: (body) => body.action === "delete",
  or: { hold: "alone", what: "change a journal issue on the website, or its DOI", risk: 1, where: "Journal, on the issue", when: (body) => body[ISSUE_LIVE_FLAG] === true },
};

// On the site, dated onto it, or deposited with Crossref; otherwise ordinary.
const ARTICLE_CHANGE: KeyHold = { hold: "alone", what: "change a journal article on the website, which deposits its DOI with Crossref", risk: 1, where: "Journal, on the article", when: (body) => body[ARTICLE_LIVE_FLAG] === true };

export const JOURNAL_TOOLS = {
  // A PDF into the build its screen starts; checked and published in Harbour.
  upload_journal_pdf: { method: "POST", route: "/api/mcp/tools/upload_journal_pdf/[id]", id: ["article_id", "issue_id"] },
  journal_build: { method: "GET", route: "/api/mcp/tools/journal_build" },
  // Refused to every key, by its check (services/agent-journal-build.ts).
  publish_journal_build: { method: "POST", route: "/api/mcp/tools/publish_journal_build/[id]", id: "article_id" },
  journal_articles: { method: "GET", route: "/api/mcp/tools/journal_articles" },
  journal_issues: { method: "GET", route: "/api/mcp/tools/journal_issues" },
  journal_authors: { method: "GET", route: "/api/mcp/tools/journal_authors" },
  issue_articles_without_doi: { method: "GET", route: "/api/mcp/tools/issue_articles_without_doi" },
  journal_readership: { method: "GET", route: "/api/mcp/tools/journal_readership" },
  // Configure journal, read only.
  journal_settings: { method: "GET", route: "/api/mcp/tools/journal_settings" },
  // Phase B: the journal (services/agent-changes.ts).
  rename_journal_author: { method: "POST", route: "/api/mcp/tools/rename_journal_author" },
  set_submissions_close: { method: "POST", route: "/api/mcp/tools/set_submissions_close" },
  // Phase 3a: Harbour's alone once the article is on the site, dated or deposited
  // (services/agent-journal-changes.ts). Logged against the article; a new one is a create (lib/api-key-limits.ts
  // CREATE_ROUTES), logged against the article once made (`noteKeyCreated`).
  change_article: { method: "POST", route: "/api/mcp/tools/change_article/[id]", id: "article_id" },
  // Phase 3b (services/agent-journal-articles.ts, -issues.ts, -authors.ts):
  // a bulk change is Harbour's alone once an article it names is on the site. Each article a bulk call names is in its `article_ids`
  // list, so each counts toward the key's bulk limits.
  bulk_update_articles: { method: "POST", route: "/api/mcp/tools/bulk_update_articles" },
  delete_articles: { method: "POST", route: "/api/mcp/tools/delete_articles" },
  change_issue: { method: "POST", route: "/api/mcp/tools/change_issue/[id]", id: "issue_id" },
  issue_calls: { method: "POST", route: "/api/mcp/tools/issue_calls/[id]", id: "issue_id" },
  merge_authors: { method: "POST", route: "/api/mcp/tools/merge_authors/[id]", id: "author_id" },
} as const satisfies Record<string, McpToolRoute>;

export const JOURNAL_KEY_ROUTES: Record<string, KeyRouteEntry> = {
  "/api/mcp/tools/upload_journal_pdf/[id]": { POST: "ordinary" },
  // The published journal as its screens read it. An author comes without a
  // member link (services/journal-authors.ts): no one's details.
  "/api/mcp/tools/journal_articles": "ordinary",
  "/api/mcp/tools/journal_build": "ordinary",
  "/api/mcp/tools/publish_journal_build/[id]": { POST: "ordinary" },
  "/api/mcp/tools/journal_issues": "ordinary",
  "/api/mcp/tools/journal_authors": "ordinary",
  "/api/mcp/tools/issue_articles_without_doi": "ordinary",
  // Counts of reads and downloads: no one's details.
  "/api/mcp/tools/journal_readership": "ordinary",
  // The default access, the prices and a new issue's call timings: no one named.
  "/api/mcp/tools/journal_settings": "ordinary",
  "/api/mcp/tools/rename_journal_author": { POST: "ordinary" },
  "/api/mcp/tools/set_submissions_close": { POST: "ordinary" },
  // Phase 3a. An article's change on the site shows on its page at once and
  // goes to Crossref with its DOI, in words a key may have read anywhere,
  // beside author names and abstracts others typed (risk 1). One off the
  // site, dated nowhere and depositing nothing, is ordinary (the 2 Nov hold
  // rule, : a new article included, which never mints a DOI.
  "/api/mcp/tools/change_article/[id]": { POST: ARTICLE_CHANGE },
  // Phase 3b. Many articles in one call, once one is on the site or would be
  // (risk 2), ordinary while all stay off it and nothing is deposited; deleting
  // articles, an issue or an author can't be undone, done to records nobody
  // is looking at (risk 3); an issue's change once live shows on the site in
  // words a key may have read anywhere (risk 1); a call for contributions is
  // an email on its way to a saved view (risk 2).
  "/api/mcp/tools/bulk_update_articles": { POST: { hold: "alone", what: "change journal articles on the website, which deposits their DOIs with Crossref", risk: 2, where: "Journal, Articles", when: (body) => body[ARTICLES_LIVE_FLAG] === true } },
  "/api/mcp/tools/delete_articles": { POST: aloneOf("delete journal articles", 3, "Journal, Articles") },
  "/api/mcp/tools/change_issue/[id]": { POST: ISSUE_CHANGE },
  "/api/mcp/tools/issue_calls/[id]": { POST: aloneOf("change an issue's calls for contributions, which email", 2, "Journal, on the issue, Calls") },
  "/api/mcp/tools/merge_authors/[id]": { POST: aloneOf("merge or delete a journal author", 3, "Journal, Authors") },
};
