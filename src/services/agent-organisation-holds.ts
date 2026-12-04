import type { HoldEntry } from "./agent-holds.js";

// Organisation's checked tools (lib/mcp-tools/organisation.ts): the committee,
// each change checked before it runs (services/agent-committee.ts). Institutions stay read-only
// to agents (docs/agents-parity.md, 3 Nov).

export const ORGANISATION_HOLDS: Record<string, HoldEntry> = {
  "/api/mcp/tools/appoint_to_committee/[id]": {
    check: async (actor, _id, body) => (await import("./agent-committee.js")).assertAppoint(actor, body),
  },
  "/api/mcp/tools/end_committee_appointment/[id]": {
    check: async (actor, id) => (await import("./agent-committee.js")).assertEndAppointment(actor, id),
  },
  "/api/mcp/tools/committee_posts/[id]": {
    check: async (actor, _id, body) => (await import("./agent-committee.js")).assertPostChange(actor, body),
  },
};
