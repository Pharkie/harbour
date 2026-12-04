import type { HoldEntry } from "./agent-holds.js";

// Reports' held tools (lib/mcp-tools/reports.ts): the check made before every
// call and its dry run (services/agent-holds.ts).

export const REPORTS_HOLDS: Record<string, HoldEntry> = {
  // A report: its permissions, and a period only where it takes one.
  "/api/mcp/tools/run_report": {
    check: async (actor, _id, body) => (await import("./mcp-reports.js")).assertReportCall(actor, body),
  },
};
