// The parity check between the admin and the MCP tools (docs/agents-parity.md):
// every /api route a staff screen calls is in exactly one of three tables.
// Client-safe: pure data. tests/unit/agent-parity.test.ts walks src/admin for
// the routes, and fails on a route in none of the tables, a route in two, an
// entry no screen calls any more, and a gap that disagrees with the plan.
//
// A key is "METHOD /api/path", the path spelled as its file under
// src/pages/api is, and the methods are those the file exports.
//
// - AGENT_TOOLS: the tools that do it. What a route does beyond them is ruled
//   out (the plan's "Ruled out" row), never still to build.
// - WEBSITE_ONLY: no tool, now or planned, with the reason. A reason starts
//   with one of WEBSITE_ONLY_REASONS: a risk from 1 to 4, the Settings
//   ruling, sign-in and staff access, the plan's "Not planned", a public route
//   no staff screen acts through, or the screen's own aid.
// - KNOWN_GAPS: the plan's gap rows, each tool with its phase. A route a tool
//   already does in part names it in `partly`. A phase that builds a tool
//   moves its routes to AGENT_TOOLS and deletes its rows from the plan: the
//   check fails while a built tool is still listed here, unless `widen` says
//   the gap widens a tool that exists.

import { EMAILS_PARITY } from "./agent-parity/emails.js";
import { EVENTS_PARITY } from "./agent-parity/events.js";
import { JOURNAL_PARITY } from "./agent-parity/journal.js";
import { MEMBERSHIP_PARITY } from "./agent-parity/membership.js";
import { ORGANISATION_PARITY } from "./agent-parity/organisation.js";
import { PEOPLE_PARITY } from "./agent-parity/people.js";
import { REPORTS_PARITY } from "./agent-parity/reports.js";
import { SHARED_PARITY } from "./agent-parity/shared.js";
import type { AreaParity, KnownGap } from "./agent-parity/types.js";
import { WEBSITE_PARITY } from "./agent-parity/website.js";
import type { McpToolName } from "./mcp-tools.js";
import type { KeyHold, KeyRouteEntry } from "./api-key-rules.js";

export type { KnownGap, ParityPhase } from "./agent-parity/types.js";

export const WEBSITE_ONLY_REASONS = [
  "Risk 1",
  "Risk 2",
  "Risk 3",
  "Risk 4",
  "Settings: read-only to agents",
  "Sign-in and staff access",
  "Not planned",
  "Public",
  "The screen's own",
] as const;

/** Routes a screen builds from variables, which the scan of its literals cannot
 *  see, with the screen that calls each. */
export const CALLED_INDIRECTLY: Record<string, string> = {
  "/api/campaigns/[id]/pause": "SendProgress.tsx",
  "/api/campaigns/[id]/resume": "SendProgress.tsx",
  "/api/campaigns/[id]/cancel": "SendProgress.tsx",
  "/api/campaigns/[id]/start-now": "SendProgress.tsx",
  "/api/events/[id]/proposals/[proposalId]/decision": "event/ProposalsReview.tsx",
  "/api/events/[id]/proposals/[proposalId]/link": "event/ProposalsReview.tsx",
  "/api/events/[id]/proposals/[proposalId]/spam": "event/ProposalsReview.tsx",
  "/api/events/[id]/proposals/[proposalId]/speakers": "event/ProposalsReview.tsx",
  "/api/events/[id]/proposal-calls/[callId]": "ScheduledCalls.tsx",
  "/api/journal/issues/[id]/calls/[callId]": "ScheduledCalls.tsx",
  "/api/members/[id]/work-locations/[locationId]": "MemberWorkLocations.tsx",
  "/api/reports/postal-list": "Reports.tsx (lib/reports.ts)",
  "/api/reports/unplaced-addresses/retry": "Reports.tsx (lib/reports.ts)",
};

/** Literals the scan finds that name no single route, with the routes they reach. */
export const BUILT_FROM_PARTS: Record<string, string[]> = {
  "/api/campaigns/[x]/[x]": ["/api/campaigns/[id]/pause", "/api/campaigns/[id]/resume", "/api/campaigns/[id]/cancel", "/api/campaigns/[id]/start-now"],
};

// 🛑 ONE FILE PER AREA (lib/agent-parity/<area>.ts), as lib/mcp-tools/ is:
// a builder places its area's routes in its own file only. The tables here are
// their merge; a route two areas place in the same table is in DOUBLED, and
// the test fails on it.
const AREAS: Record<string, AreaParity> = {
  people: PEOPLE_PARITY,
  membership: MEMBERSHIP_PARITY,
  events: EVENTS_PARITY,
  website: WEBSITE_PARITY,
  journal: JOURNAL_PARITY,
  emails: EMAILS_PARITY,
  reports: REPORTS_PARITY,
  organisation: ORGANISATION_PARITY,
  shared: SHARED_PARITY,
};

/** Routes two areas both place in one table, as "table route: area, area". */
export const DOUBLED: string[] = [];

function merged<K extends keyof AreaParity>(table: K): NonNullable<AreaParity[K]> {
  const out: Record<string, unknown> = {};
  const from: Record<string, string> = {};
  for (const [area, rows] of Object.entries(AREAS))
    for (const [route, row] of Object.entries(rows[table] ?? {})) {
      if (route in out) DOUBLED.push(`${table} ${route}: ${from[route]}, ${area}`);
      out[route] = row;
      from[route] = area;
    }
  return out as NonNullable<AreaParity[K]>;
}

export const AGENT_TOOLS: Record<string, McpToolName[]> = merged("agentTools");
export const WEBSITE_ONLY: Record<string, string> = merged("websiteOnly");
export const KNOWN_GAPS: Record<string, KnownGap> = merged("knownGaps");

/** The holds in one row of a key's route table, wherever the row keeps them. */
export function holdsOf(entry: KeyRouteEntry): KeyHold[] {
  const rules = typeof entry === "string" || "hold" in entry || "people" in entry ? [entry] : Object.values(entry);
  return rules.flatMap((r) => {
    if (r === undefined || typeof r === "string") return [];
    const chain = (h: KeyHold): KeyHold[] => [h, ...(h.or ? chain(h.or) : [])];
    if ("hold" in r) return chain(r);
    return r.rule && typeof r.rule !== "string" ? chain(r.rule) : [];
  });
}
