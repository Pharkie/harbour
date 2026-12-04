// Reports' rows in the parity check (lib/agent-parity.ts, docs/agents-parity.md).
// Client-safe: pure data.

import type { AreaParity } from "./types.js";

export const REPORTS_PARITY: AreaParity = {
  agentTools: {
    "GET /api/reports": ["list_reports"],
    "GET /api/reports/[key]": ["run_report"],
    "GET /api/reports/broken-links": ["broken_links"],
    "GET /api/audit": ["activity_log"],
    "POST /api/reports/broken-links": ["broken_link_check"],
    "POST /api/reports/unplaced-addresses/retry": ["retry_unplaced_addresses"],
    "GET /api/reports/unplaced-addresses/retry": ["retry_unplaced_addresses"],
  },
  websiteOnly: {
    "POST /api/reports/postal-list": "Risk 2: the newsletter postal list, every active member's address (R22, #28)",
  },
};
