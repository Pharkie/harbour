// Organisation's rows in the parity check (lib/agent-parity.ts, docs/agents-parity.md).
// Client-safe: pure data.

import type { AreaParity } from "./types.js";

export const ORGANISATION_PARITY: AreaParity = {
  agentTools: {
    "GET /api/committee": ["committee"],
    "POST /api/committee": ["committee_posts"],
    "PATCH /api/committee/positions/[id]": ["committee_posts"],
    "DELETE /api/committee/positions/[id]": ["committee_posts"],
    "POST /api/committee/positions/[id]/appointments": ["appoint_to_committee"],
    // A holder's name as shown and a relink stay in Harbour (the tool's description).
    "PATCH /api/committee/appointments/[id]": ["appoint_to_committee"],
    "DELETE /api/committee/appointments/[id]": ["end_committee_appointment"],
    "GET /api/institutions": ["institutions"],
  },
  websiteOnly: {
    // Read-only to agents: read by institutions; changed in Harbour.
    "POST /api/institutions": "Settings: read-only to agents (I2 to I5, institutions: read-only to agents, 3 Nov)",
    "PUT /api/institutions": "Settings: read-only to agents (I2 to I5, institutions: read-only to agents, 3 Nov)",
    "PATCH /api/institutions/[id]": "Settings: read-only to agents (I2 to I5, institutions: read-only to agents, 3 Nov)",
    "DELETE /api/institutions/[id]": "Settings: read-only to agents (I2 to I5, institutions: read-only to agents, 3 Nov)",
  },
};
