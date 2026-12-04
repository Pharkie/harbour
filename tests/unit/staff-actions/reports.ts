// What Reports' staff actions need, by the service file that holds
// each (staff-actions-table.ts). Not a test file.

import type { Entry } from "./types.js";

export const REPORTS_ACTIONS: Record<string, Record<string, Entry>> = {
  // A report's own permissions, asked through assertCan, before a hold and in the tool.
  "mcp-reports": { assertReportCall: "none" },
  // Figures only: the Committee overview's one capability, and no person.
  "committee-overview": { committeeOverview: "reports.committee-overview read" },
  "postal-list": { exportPostalList: "reports.postal-list read" },
  "reports": { visibleReports: "none", visibleExternalReports: "none", visibleDownloads: "none", externalReportsOverview: "none", reportsOverview: "none", reportsIndexFigures: "none",
    runReport: ["reports.membership-figures read", "membership-breakdown"] },
};
