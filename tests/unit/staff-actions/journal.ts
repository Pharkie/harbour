// What Journal's staff actions need, by the service file that holds
// each (staff-actions-table.ts). Not a test file.

import { NOTHING, type Entry } from "./types.js";

export const JOURNAL_ACTIONS: Record<string, Record<string, Entry>> = {
  "agent-journal-changes": { assertArticleChange: "journal edit", changeArticleForKey: "journal edit" },
  "agent-journal-articles": { assertBulkArticleChange: "journal edit", bulkUpdateArticlesForKey: "journal edit", assertArticlesDelete: "journal edit", deleteArticlesForKey: "journal edit" },
  "agent-journal-issues": { assertIssueChange: "journal edit", changeIssueForKey: "journal edit", assertIssueCallChange: "journal edit", changeIssueCallsForKey: "journal edit" },
  "agent-journal-authors": { assertAuthorMerge: "journal edit", mergeAuthorsForKey: "journal edit" },
  "archive-checker": { canUseChecker: "none", listForChecker: "self", getCheckerArticle: "self", submitReview: ["journal edit", NOTHING, "recheck", null], problemQueue: "journal read" },
  "article-corrections": { setArticlePages: "journal edit", referenceKindNow: "journal read", setReferenceKind: "journal edit", articlePdfPlan: "journal edit", replaceArticlePdf: "journal edit" },
  "article-rebuild": { rebuildTarget: "journal edit", liveRebuildFor: "journal read", startArticleRebuild: "journal edit", addArticleFromPdf: "journal edit",
    articleRebuildPlan: "journal edit", commitArticleRebuild: "journal edit" },
  "article-revisions": { supersedeArticle: "journal edit", listArticleRevisions: "journal read", getRevisionGalley: "journal read" },
  "doi": { assignDoi: "journal edit", submitDoi: "journal edit", checkDoiStatus: "journal edit", markImportedDoisStale: "journal edit", countDoisNeedingDeposit: "journal read",
    redepositAllStale: "journal edit", depositPublishedIssue: "journal edit", depositArticle: "journal edit", depositIssue: "journal edit",
    assignIssueOwnDoi: "journal edit", submitIssueOwnDoi: "journal edit", checkIssueOwnDoi: "journal edit" },
  "galleys": { getGalleyForDownload: "none", uploadGalley: "journal edit", overrideHtmlGalley: "journal edit", deleteGalley: "journal edit" },
  "journal-archive-build": { requestArchiveBuild: "superadmin", latestArchiveBuild: "superadmin", archiveBuildFile: "superadmin" },
  "journal-authors": { listAuthorsForAdmin: "journal read", getAuthorForAdmin: "journal read", updateAuthor: "journal edit", planAuthorMerge: "journal read", mergeAuthors: "journal edit",
    deleteAuthor: "journal edit" },
  "journal-calls": { listIssueCalls: "journal read", nextIssueNudge: "journal read", syncIssueCalls: "none", addIssueCall: "journal edit", updateIssueCall: "journal edit",
    removeIssueCall: "journal edit" },
  "journal-export": { crossrefUrlRows: "journal read", buildArchivePlan: "journal read", journalMetadataEntries: "superadmin" },
  "agent-journal-build": { journalBuild: "journal edit" },
  "journal-build-view": { issueBuildState: "journal read", issueBuildPlan: "journal read" },
  "journal-import": { importIssue: "journal edit" },
  "journal-retire": { retireJointReviews: "journal edit" },
  "journal-issue-upload": { startIssueBuildFromPdf: "journal edit" },
  "journal-issue-build": { startIssueBuild: "journal edit", latestIssueBuild: "journal read", getIssueBuild: "journal read", buildArticle: "journal read", latestArticleBuild: "journal read", markPublished: "journal edit", discardIssueBuild: "journal edit" },
  "journal-stats": { shouldCountUsage: "none", recordUsageBeacon: "none",
    getJournalStats: "journal read", getArticleUsage: "journal read", getIssueUsage: "journal read", journalStatsCsv: "journal read" },
  "journal": { getIssueCover: "none", getIssuePdf: "none", listArticlesForAdmin: "journal read", listIssuesForAdmin: "journal read", listSectionsForAdmin: "journal read", getArticleForAdmin: "journal read",
    updateArticle: "journal edit", createArticle: "journal edit", createIssue: "journal edit", getIssueForAdmin: "journal read", updateIssue: "journal edit",
    reorderIssueArticles: "journal edit", deleteIssue: "journal edit", bulkUpdateArticles: "journal edit", deleteArticles: "journal edit", deleteArticle: "journal edit",
    createAuthor: "journal edit", hasReadAccess: "none", purchaseArticle: "self", purchaseIssue: "self" },
};
