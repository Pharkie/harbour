import type { HoldEntry } from "./agent-holds.js";

// Membership's held tools (lib/mcp-tools/membership.ts): the check made before
// every call and its dry run (services/agent-holds.ts).

export const MEMBERSHIP_HOLDS: Record<string, HoldEntry> = {
  // A read that names every payer (risk 2): the money list's gate, and its filters.
  "/api/mcp/tools/list_payments": {
    check: async (actor, _id, body) => (await import("./mcp-membership.js")).assertPaymentsCall(actor, body),
  },
  // Phase B (services/agent-changes.ts).
  "/api/mcp/tools/change_membership_tier/[id]": {
    check: async (actor, id, body) => (await import("./agent-changes.js")).assertTierChange(actor, id, body),
  },
  // Phase C (services/agent-wide-changes.ts).
  "/api/mcp/tools/approve_ukcp_renewals": {
    check: async (actor, _id, body) => (await import("./agent-wide-changes.js")).assertRenewalApprovals(actor, body),
  },
  // Phase 3a, one person each (services/agent-membership-changes.ts).
  "/api/mcp/tools/turn_off_auto_renewal/[id]": {
    check: async (actor, id, body) => (await import("./agent-membership-changes.js")).assertAutoRenewalOff(actor, id, body),
  },
  "/api/mcp/tools/review_ukcp_renewal/[id]": {
    check: async (actor, id, body) => (await import("./agent-membership-changes.js")).assertRenewalQuery(actor, id, body),
  },
  // Phase 3b, one person each (services/agent-membership-renewals.ts).
  "/api/mcp/tools/decide_free_year/[id]": {
    check: async (actor, id, body) => (await import("./agent-membership-renewals.js")).assertFreeYearDecision(actor, id, body),
  },
  "/api/mcp/tools/ukcp_renewal_items/[id]": {
    check: async (actor, id, body) => (await import("./agent-membership-renewals.js")).assertRenewalItem(actor, id, body),
  },
};
