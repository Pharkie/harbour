// The parity check's rows no one area owns (lib/agent-parity.ts): Settings,
// sign-in and staff access, and the Settings panels' shared read.
// Client-safe: pure data.

import type { AreaParity } from "./types.js";

export const SHARED_PARITY: AreaParity = {
  agentTools: {
    // Settings: its three section panels, read only. The rest of
    // what it reads, Settings proper, stays in Harbour, signed in (St1).
    "GET /api/settings": ["journal_settings", "event_settings", "email_settings"],
  },
  websiteOnly: {
    // Read-only to agents: read by journal_settings, event_settings
    // and email_settings; changed in Harbour.
    "PATCH /api/settings": "Settings: read-only to agents (St1 and the section panels, E37, J18, Em17: settings are read-only to agents, 3 Nov)",
    // Settings proper
    "GET /api/extensions": "Settings: read-only to agents (St2, add-ons)",
    "PATCH /api/extensions/[key]": "Settings: read-only to agents (St2, add-ons)",
    "POST /api/exports/database": "Settings: read-only to agents (St3, the whole database)",
    "GET /api/exports/journal-archive": "Settings: read-only to agents (St4, the journal archive)",
    "POST /api/exports/journal-archive": "Settings: read-only to agents (St4, the journal archive)",
    "GET /api/exports/journal-archive/[id]": "Settings: read-only to agents (St4, the journal archive)",
    // The Committee overview: the Chair's own page of figures, read in Harbour by the Chair (20 Nov).
    "GET /api/reports/committee-overview": "Not planned: the Committee overview is the Chair's own page of figures, read in Harbour",
    // Sign-in and staff access (risk 4)
    "POST /api/auth/logout": "Sign-in and staff access: signing out",
    "GET /api/staff-access": "Sign-in and staff access: who holds each role (S1)",
    "PATCH /api/members/[id]/role": "Sign-in and staff access: giving or removing a role (S2)",
    "POST /api/members/[id]/2fa-reset": "Sign-in and staff access: resetting two-factor (S3)",
    "GET /api/members/[id]/ai-access": "Sign-in and staff access: the AI agent access tick (S4)",
    "PATCH /api/members/[id]/ai-access": "Sign-in and staff access: the AI agent access tick (S4)",
    "PATCH /api/api-keys/[id]": "Sign-in and staff access: pausing or deleting a key (S4)",
    "GET /api/api-keys/pause-all": "Sign-in and staff access: pausing all keys (S5)",
    "POST /api/api-keys/pause-all": "Sign-in and staff access: pausing all keys (S5)",
  },
};
