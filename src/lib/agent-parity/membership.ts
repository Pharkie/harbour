// Membership's rows in the parity check (lib/agent-parity.ts, docs/agents-parity.md).
// Client-safe: pure data.

import type { AreaParity } from "./types.js";

export const MEMBERSHIP_PARITY: AreaParity = {
  agentTools: {
    // Query only: Harbour has no decline, and approving is approve_ukcp_renewals.
    "POST /api/accreditation/[id]/review": ["approve_ukcp_renewals", "review_ukcp_renewal"],
    "POST /api/members/[id]/auto-renewal": ["turn_off_auto_renewal"],
    "POST /api/gift-aid/claims": ["file_gift_aid_claim"],
    "DELETE /api/gift-aid/claims/[id]": ["file_gift_aid_claim"],
    "POST /api/members/[id]/tier": ["change_membership_tier"],
    "GET /api/accreditation/queue": ["ukcp_renewals_waiting"],
    "POST /api/accreditation/approve": ["approve_ukcp_renewals"],
    "GET /api/membership-tiers": ["membership_tiers"],
    "GET /api/membership-tiers/manage": ["membership_tiers"],
    "GET /api/members/[id]/renewals/[year]": ["ukcp_renewal"],
    "GET /api/members/[id]/cpd-history": ["ukcp_renewal"],
    "GET /api/members/[id]/supervision-confirmations": ["ukcp_renewal"],
    "GET /api/gift-aid/claims": ["gift_aid_claims"],
    "GET /api/donations": ["list_payments"],
    "GET /api/donations/[id]": ["get_payment"],
    "POST /api/accreditation/[id]/fee": ["ukcp_renewal_items"],
    // A note's words only: a file is added in Harbour.
    "POST /api/accreditation/[id]/admin-items": ["ukcp_renewal_items"],
    "DELETE /api/accreditation/admin-item/[itemId]": ["ukcp_renewal_items"],
    "POST /api/accreditation/supervision/[id]/request": ["ukcp_renewal_items"],
    "GET /api/members/[id]/free-year": ["decide_free_year"],
    "POST /api/members/[id]/free-year": ["decide_free_year"],
  },
  websiteOnly: {
    "GET /api/notifications": "The screen's own: queue for the signed-in committee role holder",
    "POST /api/notifications": "Risk 3: resolving a held payment can issue an irreversible refund and requires a signed-in decision",
    // A move off a student tier swaps the Stripe Price today, which no Undo reaches (17 Nov).
    "POST /api/members/[id]/tier-move": "Risk 3: a move off a student tier swaps the Stripe Price today, which no Undo reaches; made or cancelled on the record (17 Nov)",
    "DELETE /api/members/[id]/tier-move": "Risk 3: a move off a student tier swaps the Stripe Price today, which no Undo reaches; made or cancelled on the record (17 Nov)",
    "POST /api/donations/[id]/settle": "Risk 3: says what happened to money, and no Undo reaches it; made signed in, on the payment",
    "POST /api/gift-aid/schedule": "Risk 2: the HMRC schedule names every donor (M18, #28)",
    "POST /api/exports/payments": "Risk 2: the payments download names every payer (M21, #28)",
    // Read-only to agents: read by membership_tiers; changed in Harbour.
    "POST /api/membership-tiers": "Settings: read-only to agents (M3 to M6, membership tiers: read-only to agents, 3 Nov)",
    "PUT /api/membership-tiers": "Settings: read-only to agents (M3 to M6, membership tiers: read-only to agents, 3 Nov)",
    "PATCH /api/membership-tiers/[id]": "Settings: read-only to agents (M3 to M6, membership tiers: read-only to agents, 3 Nov)",
    "GET /api/membership-tiers/[id]/archive": "Settings: read-only to agents (M3 to M6, membership tiers: read-only to agents, 3 Nov)",
    "POST /api/membership-tiers/[id]/archive": "Settings: read-only to agents (M3 to M6, membership tiers: read-only to agents, 3 Nov)",
    "POST /api/membership-tiers/[id]/restore": "Settings: read-only to agents (M3 to M6, membership tiers: read-only to agents, 3 Nov)",
  },
};
