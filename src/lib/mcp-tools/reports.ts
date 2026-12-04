// Reports' tools (services/mcp-reports.ts): the route each call is screened
// as, and how the key's route table treats it (lib/api-key-routes.ts).
// Client-safe.

import { peopleListed, type KeyRouteEntry, type McpToolRoute } from "../api-key-rules.js";

export const REPORTS_TOOLS = {
  list_reports: { method: "GET", route: "/api/mcp/tools/list_reports" },
  run_report: { method: "GET", route: "/api/mcp/tools/run_report" },
  broken_links: { method: "GET", route: "/api/mcp/tools/broken_links" },
  activity_log: { method: "GET", route: "/api/mcp/tools/activity_log" },
  // Phase 2: the reports' own buttons. The one person or link is in the
  // path, so each counts as its own record toward the key's bulk limit.
  retry_unplaced_addresses: { method: "POST", route: "/api/mcp/tools/retry_unplaced_addresses/[id]", id: "person_id" },
  broken_link_check: { method: "POST", route: "/api/mcp/tools/broken_link_check/[id]", id: "link_id" },
} as const satisfies Record<string, McpToolRoute>;

export const REPORTS_KEY_ROUTES: Record<string, KeyRouteEntry> = {
  "/api/mcp/tools/list_reports": "ordinary",
  // A link on a listed member's profile names them: counted as opening them.
  "/api/mcp/tools/broken_links": peopleListed,
  // A page of the log names the people it acted on: counted as opening them.
  "/api/mcp/tools/activity_log": peopleListed,
  // One person's address looked up again opens them: counted by the handler.
  "/api/mcp/tools/retry_unplaced_addresses/[id]": { POST: peopleListed },
  // A fresh check, or a link's mark: nobody named.
  "/api/mcp/tools/broken_link_check/[id]": { POST: "ordinary" },
  // A report naming people counts them (the handler), within the key's permissions.
  "/api/mcp/tools/run_report": peopleListed,
};
