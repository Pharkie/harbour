// Membership's tools (services/mcp-membership.ts): tiers, UKCP renewals,
// Gift Aid claims and payments. The
// route each call is screened as, and how the key's route table treats it
// (lib/api-key-routes.ts). Client-safe.

import { aloneOf, peopleListed, person, type KeyRouteEntry, type McpToolRoute } from "../api-key-rules.js";

export const MEMBERSHIP_TOOLS = {
  membership_tiers: { method: "GET", route: "/api/mcp/tools/membership_tiers" },
  ukcp_renewals_waiting: { method: "GET", route: "/api/mcp/tools/ukcp_renewals_waiting", module: "ukcp" },
  ukcp_renewal: { method: "GET", route: "/api/mcp/tools/ukcp_renewal/[id]", id: "person_id", module: "ukcp" },
  gift_aid_claims: { method: "GET", route: "/api/mcp/tools/gift_aid_claims" },
  list_payments: { method: "GET", route: "/api/mcp/tools/list_payments" },
  get_payment: { method: "GET", route: "/api/mcp/tools/get_payment/[id]", id: "payment_id" },
  // Phase 2: a reversible mark, no money moves.
  file_gift_aid_claim: { method: "POST", route: "/api/mcp/tools/file_gift_aid_claim" },
  // Phase B: a membership (services/agent-changes.ts).
  change_membership_tier: { method: "POST", route: "/api/mcp/tools/change_membership_tier/[id]", id: "person_id" },
  // Phase C: many people (services/agent-wide-changes.ts).
  approve_ukcp_renewals: { method: "POST", route: "/api/mcp/tools/approve_ukcp_renewals", module: "ukcp" },
  // Phase 3a: one person each (services/agent-membership-changes.ts).
  turn_off_auto_renewal: { method: "POST", route: "/api/mcp/tools/turn_off_auto_renewal/[id]", id: "person_id" },
  review_ukcp_renewal: { method: "POST", route: "/api/mcp/tools/review_ukcp_renewal/[id]", id: "renewal_id", module: "ukcp" },
  // Phase 3b: one person each, but a renewal's private note
  // (services/agent-membership-renewals.ts).
  decide_free_year: { method: "POST", route: "/api/mcp/tools/decide_free_year/[id]", id: "person_id" },
  ukcp_renewal_items: { method: "POST", route: "/api/mcp/tools/ukcp_renewal_items/[id]", id: "renewal_id", module: "ukcp" },
} as const satisfies Record<string, McpToolRoute>;

export const MEMBERSHIP_KEY_ROUTES: Record<string, KeyRouteEntry> = {
  // Tiers: names, fees and counts, no person.
  "/api/mcp/tools/membership_tiers": "ordinary",
  // One person's renewals, by the path: counts as opening them, and the
  // members whose hours they confirmed are counted by the handler.
  "/api/mcp/tools/ukcp_renewal/[id]": person("id"),
  // Claims filed and the next claim's totals: no donor named.
  "/api/mcp/tools/gift_aid_claims": "ordinary",
  // Marking a claim filed with HMRC, or undoing the mark: no donor named, no
  // money moved (docs/agents-parity.md, "What the hold rule moved").
  "/api/mcp/tools/file_gift_aid_claim": { POST: aloneOf("file a Gift Aid claim", 2, "Reports, Gift Aid") },
  // 🛑 THE PAYMENTS LIST NAMES EVERY PAYER: runs, each payer counted (risk 2, the
  // 28 Oct ruling on reports naming people), and its payers count.
  "/api/mcp/tools/list_payments": peopleListed,
  // One payment names its payer: counted by the handler.
  "/api/mcp/tools/get_payment/[id]": peopleListed,
  // A queue of named renewals, a disclosure only as a flag: its people count.
  "/api/mcp/tools/ukcp_renewals_waiting": peopleListed,
  // Answers with the person's name, so it counts as opening them.
  "/api/mcp/tools/change_membership_tier/[id]": { POST: person("id") },
  "/api/mcp/tools/approve_ukcp_renewals": { POST: aloneOf("approve UKCP renewals", 2, "Membership, UKCP renewals") },
  // Phase 3a. Turning auto-renewal off stops a card being charged and emails
  // the member, and can land on the wrong member with nobody looking (risk 3).
  // A query sends the member the key's own note (risk 1); its route check
  // counts the member.
  "/api/mcp/tools/turn_off_auto_renewal/[id]": { POST: person("id", aloneOf("turn off a member's auto-renewal by card", 3, "On their record in Harbour, People, Membership")) },
  "/api/mcp/tools/review_ukcp_renewal/[id]": { POST: aloneOf("decide a UKCP renewal", 1, "Membership, UKCP renewals") },
  // Phase 3b. A free first year starts a membership nobody pays for, or turns
  // an applicant away by email, and can land on the wrong applicant with
  // nobody looking (risk 3). A renewal's fee recorded as paid puts money on
  // the books, a note or file deleted is gone for good, a shared note puts
  // the key's words before the member (risk 1), and asking a supervisor
  // emails them and clears their confirmation (risk 3); its route check
  // counts the member, as the handler does. A private note is ordinary: it
  // reaches nobody and is deleted on the renewal (the hold rule).
  "/api/mcp/tools/decide_free_year/[id]": { POST: person("id", aloneOf("approve or decline a free first year of membership", 3, "On their record in Harbour, People, Membership")) },
  "/api/mcp/tools/ukcp_renewal_items/[id]": { POST: { hold: "alone", what: "change a UKCP renewal's fee, shared notes or supervisor requests", risk: 3, where: "Membership, UKCP renewals", when: (body) => !(body.action === "add_note" && body.shared !== true) } },
};
