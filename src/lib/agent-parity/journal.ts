// Journal's rows in the parity check (lib/agent-parity.ts, docs/agents-parity.md).
// Client-safe: pure data.

import type { AreaParity } from "./types.js";

export const JOURNAL_PARITY: AreaParity = {
  agentTools: {
    "POST /api/journal/from-pdf": ["upload_journal_pdf"],
    "POST /api/journal/[id]/rebuild": ["upload_journal_pdf"],
    "GET /api/journal/[id]/rebuild": ["journal_build"],
    "GET /api/journal/[id]/rebuild/plan": ["journal_build"],
    "GET /api/journal/issue-builds": ["journal_build"],
    "GET /api/journal/issue-builds/[id]": ["journal_build"],
    "GET /api/journal/issue-builds/[id]/publish": ["journal_build"],
    "POST /api/journal/issue-builds": ["upload_journal_pdf"],
    "GET /api/journal": ["journal_articles"],
    // Journal > Pages and its editor's link picker. find_pages gives a Journal
    // admin's key the journal's own pages and the published ones; the editor's
    // own calls (/api/website/pages/[id]: get_page, change_live_page,
    // page_versions, restore_page_version, page_links_here, unpublish_page)
    // let Journal through on those pages (services/site-pages.ts `assertPageAccess`).
    "GET /api/journal/pages": ["find_pages"],
    "GET /api/journal/linkable-pages": ["find_pages"],
    "GET /api/journal/[id]": ["journal_articles"],
    "GET /api/journal/[id]/revisions": ["journal_articles"],
    "GET /api/journal/issues": ["journal_issues"],
    "GET /api/journal/issues/[id]": ["journal_issues"],
    "GET /api/journal/authors": ["journal_authors"],
    "GET /api/journal/authors/[id]": ["journal_authors"],
    "GET /api/journal/stats": ["journal_readership"],
    "GET /api/journal/stats/export": ["journal_readership"],
    "GET /api/journal/[id]/usage": ["journal_readership"],
    "GET /api/journal/issues/[id]/usage": ["journal_readership"],
    "PATCH /api/journal/authors/[id]": ["rename_journal_author"],
    "GET /api/journal/call-defaults": ["journal_settings"],
    // The article screen's save (which deposits its DOI again), its Add
    // article, and the new author its byline picker adds.
    "PATCH /api/journal/[id]": ["change_article"],
    "PUT /api/journal/[id]/pages": ["change_article"],
    "PUT /api/journal/[id]/reference-kind": ["change_article"],
    "POST /api/journal/[id]/pdf": ["upload_journal_pdf"],
    "POST /api/journal": ["change_article"],
    "POST /api/journal/authors": ["change_article"],
    // Phase 3b.
    "POST /api/journal/bulk-update": ["bulk_update_articles"],
    "DELETE /api/journal/[id]": ["delete_articles"],
    "POST /api/journal/bulk-delete": ["delete_articles"],
    "POST /api/journal/issues": ["change_issue"],
    "PATCH /api/journal/issues/[id]": ["change_issue", "set_submissions_close"],
    "DELETE /api/journal/issues/[id]": ["change_issue"],
    "PUT /api/journal/issues/[id]/articles": ["change_issue"],
    "GET /api/journal/issues/[id]/calls": ["journal_issues"],
    "POST /api/journal/issues/[id]/calls": ["issue_calls"],
    "PATCH /api/journal/issues/[id]/calls/[callId]": ["issue_calls"],
    "DELETE /api/journal/issues/[id]/calls/[callId]": ["issue_calls"],
    "DELETE /api/journal/authors/[id]": ["merge_authors"],
    "GET /api/journal/authors/[id]/merge": ["merge_authors"],
    "POST /api/journal/authors/[id]/merge": ["merge_authors"],
  },
  websiteOnly: {
    "PUT /api/journal/call-defaults": "Settings: read-only to agents (J18, Configure journal: settings are read-only to agents, 3 Nov)",
    "POST /api/journal/[id]/galley": "Not planned: correcting a build by hand (J7)",
    "POST /api/journal/[id]/rebuild/confirm": "Risk 1: publishing registers DOIs at Crossref and can't be undone, so a person does it; journal_build reads the build and gives the page",
    "GET /api/journal/galley/[id]": "Not planned: correcting a build by hand (J7)",
    "DELETE /api/journal/galley/[id]": "Not planned: correcting a build by hand (J7)",
    "GET /api/journal/revisions/[id]/[format]": "Not planned: correcting a build by hand (J7)",
    "DELETE /api/journal/issue-builds/[id]": "Not planned: correcting, running and discarding an issue build (J10)",
    "GET /api/journal/issue-builds/[id]/download": "Not planned: correcting, running and discarding an issue build (J10)",
    "POST /api/journal/issue-builds/[id]/publish": "Risk 1: publishing registers DOIs at Crossref and can't be undone, so a person does it; journal_build reads the build and gives the page",
    "POST /api/journal/issue-builds/[id]/stages/[stage]": "Not planned: correcting, running and discarding an issue build (J10)",
    "PUT /api/journal/issue-builds/[id]/toc": "Not planned: correcting, running and discarding an issue build (J10)",
    "GET /api/archive-checker/articles": "Not planned: the archive checker is a person's proofreading (J17)",
    "GET /api/archive-checker/queue": "Not planned: the archive checker is a person's proofreading (J17)",
    "POST /api/archive-checker/reviews": "Not planned: the archive checker is a person's proofreading (J17)",
    "POST /api/journal/[id]/usage": "Public: the article page's reading beacon",
    "POST /api/journal/issues/[id]/usage": "Public: the issue page's reading beacon",
    "POST /api/journal/preview": "The screen's own: the article editor's preview",
  },
  knownGaps: {},
};
