import type { HoldEntry } from "./agent-holds.js";

// Journal's held tools (lib/mcp-tools/journal.ts): the check made before every
// call and its dry run (services/agent-holds.ts).

export const JOURNAL_HOLDS: Record<string, HoldEntry> = {
  // Never runs: publishing is a person's (services/agent-journal-build.ts).
  "/api/mcp/tools/publish_journal_build/[id]": {
    check: async (_actor, id) => (await import("./agent-journal-build.js")).refusePublish(id === "none" ? null : id),
  },
  // Phase B (services/agent-changes.ts).
  "/api/mcp/tools/rename_journal_author": {
    check: async (actor, _id, body) => (await import("./agent-changes.js")).assertAuthorRename(actor, body),
  },
  "/api/mcp/tools/set_submissions_close": {
    check: async (actor, _id, body) => (await import("./agent-changes.js")).assertCloseDateChange(actor, body),
  },
  // Phase 3a (services/agent-journal-changes.ts).
  "/api/mcp/tools/change_article/[id]": {
    check: async (actor, _id, body) => (await import("./agent-journal-changes.js")).assertArticleChange(actor, body),
  },
  // Phase 3b (services/agent-journal-articles.ts, -issues.ts, -authors.ts).
  "/api/mcp/tools/bulk_update_articles": {
    check: async (actor, _id, body) => (await import("./agent-journal-articles.js")).assertBulkArticleChange(actor, body),
  },
  "/api/mcp/tools/delete_articles": {
    check: async (actor, _id, body) => (await import("./agent-journal-articles.js")).assertArticlesDelete(actor, body),
  },
  "/api/mcp/tools/change_issue/[id]": {
    check: async (actor, _id, body) => (await import("./agent-journal-issues.js")).assertIssueChange(actor, body),
  },
  "/api/mcp/tools/issue_calls/[id]": {
    check: async (actor, _id, body) => (await import("./agent-journal-issues.js")).assertIssueCallChange(actor, body),
  },
  "/api/mcp/tools/merge_authors/[id]": {
    check: async (actor, _id, body) => (await import("./agent-journal-authors.js")).assertAuthorMerge(actor, body),
  },
};
