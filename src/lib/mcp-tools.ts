// The MCP endpoint's tools (/api/mcp, services/mcp.ts), as the API key's
// detection layer sees them. Client-safe: pure data.
//
// 🛑 EVERY TOOL CALL IS SCREENED AS A REQUEST TO ITS OWN ROUTE. Each tool names
// a route under /api/mcp/tools/ and the method it counts as, and that route is
// classified in the one table every keyed request is classified in
// (lib/api-key-routes.ts): ordinary, sensitive or held. So a tool meets the
// same velocity, bulk, sensitive-field and hold rules a REST call does, and
// tests/unit/mcp-tools.test.ts fails on a tool with no entry there. These
// routes exist only for the screening: no handler answers them.
//
// A tool that changes nothing counts as a GET, whatever its REST twin's method
// (the attendee export is a POST there only so a browser never prefetches it).
// A write's `[id]` is filled from the argument `id` names, so its record is the
// person it touches (the bulk limit counts distinct records). A read's `[id]`
// names the one person it returns, so the route table's `person("id")` counts
// it toward the key's hourly cap on distinct people, with the REST reads; a
// tool returning a list counts the people in it (`peopleListed`).

// 🛑 ONE FILE PER AREA (lib/mcp-tools/<area>.ts): each holds its tools'
// routes and their rows in the key's route table, so builders working on two
// areas never edit the same table. The tables here are their spreads;
// tests/unit/mcp-tools.test.ts fails when two areas name the same tool or route.

import { EMAILS_KEY_ROUTES, EMAILS_TOOLS } from "./mcp-tools/emails.js";
import { EVENTS_KEY_ROUTES, EVENTS_TOOLS } from "./mcp-tools/events.js";
import { JOURNAL_KEY_ROUTES, JOURNAL_TOOLS } from "./mcp-tools/journal.js";
import { MEMBERSHIP_KEY_ROUTES, MEMBERSHIP_TOOLS } from "./mcp-tools/membership.js";
import { ORGANISATION_KEY_ROUTES, ORGANISATION_TOOLS } from "./mcp-tools/organisation.js";
import { PEOPLE_KEY_ROUTES, PEOPLE_TOOLS } from "./mcp-tools/people.js";
import { REPORTS_KEY_ROUTES, REPORTS_TOOLS } from "./mcp-tools/reports.js";
import { WEBSITE_KEY_ROUTES, WEBSITE_TOOLS } from "./mcp-tools/website.js";
import type { KeyRouteEntry, McpToolRoute } from "./api-key-rules.js";

export const MCP_PATH = "/api/mcp";

export const MCP_TOOL_PREFIX = "/api/mcp/tools/";

/** Each area's tools and their route-table rows, as the admin's sections are. */
export const MCP_AREAS: Record<string, { tools: Record<string, McpToolRoute>; keyRoutes: Record<string, KeyRouteEntry> }> = {
  people: { tools: PEOPLE_TOOLS, keyRoutes: PEOPLE_KEY_ROUTES },
  membership: { tools: MEMBERSHIP_TOOLS, keyRoutes: MEMBERSHIP_KEY_ROUTES },
  events: { tools: EVENTS_TOOLS, keyRoutes: EVENTS_KEY_ROUTES },
  website: { tools: WEBSITE_TOOLS, keyRoutes: WEBSITE_KEY_ROUTES },
  journal: { tools: JOURNAL_TOOLS, keyRoutes: JOURNAL_KEY_ROUTES },
  emails: { tools: EMAILS_TOOLS, keyRoutes: EMAILS_KEY_ROUTES },
  reports: { tools: REPORTS_TOOLS, keyRoutes: REPORTS_KEY_ROUTES },
  organisation: { tools: ORGANISATION_TOOLS, keyRoutes: ORGANISATION_KEY_ROUTES },
};

export const MCP_TOOL_ROUTES = {
  ...PEOPLE_TOOLS,
  ...MEMBERSHIP_TOOLS,
  ...EVENTS_TOOLS,
  ...WEBSITE_TOOLS,
  ...JOURNAL_TOOLS,
  ...EMAILS_TOOLS,
  ...REPORTS_TOOLS,
  ...ORGANISATION_TOOLS,
} as const satisfies Record<string, McpToolRoute>;

export type McpToolName = keyof typeof MCP_TOOL_ROUTES;

/** Every tool's row in the key's route table (lib/api-key-routes.ts). */
export const MCP_KEY_ROUTES: Record<string, KeyRouteEntry> = Object.assign({}, ...Object.values(MCP_AREAS).map((a) => a.keyRoutes));

/** The method and path a call to this tool is screened as. */
export function mcpToolRequest(name: McpToolName, args: Record<string, unknown>): { method: string; path: string } {
  const t: McpToolRoute = MCP_TOOL_ROUTES[name];
  const from = [t.id ?? []].flat().find((k) => args[k] !== undefined);
  const id = from ? String(args[from]) : "";
  return { method: t.method, path: t.route.replace("[id]", encodeURIComponent(id) || "none") };
}


/** `update_contact_details`'s arguments, by the `MemberUpdate` field each sets
 *  (services/members-update.ts): what the tool sends `updateMember`, and what the
 *  detection layer checks before it holds an email change. */
export const CONTACT_ARGS = {
  email: "email",
  phone: "phone",
  work_email: "workEmail",
  address: "address",
  address_line_2: "addressLine2",
  town: "town",
  postcode: "postcode",
  country: "country",
} as const;

/** The update the tool's arguments ask for: only the fields given. */
export function contactUpdateOf(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(CONTACT_ARGS).flatMap(([arg, field]) => (args[arg] !== undefined ? [[field, args[arg]]] : [])));
}
