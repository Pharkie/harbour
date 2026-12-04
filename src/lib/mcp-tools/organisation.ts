// Organisation's tools (services/mcp-organisation.ts): the committee and
// institutions, People → Committee and People → Institutions in Harbour. The
// route each call is screened as, and how the key's route table treats it
// (lib/api-key-routes.ts). Client-safe.

import { aloneOf, peopleListed, type KeyRouteEntry, type McpToolRoute } from "../api-key-rules.js";

export const ORGANISATION_TOOLS = {
  // Who holds each post now: the public /committee page's facts.
  committee: { method: "GET", route: "/api/mcp/tools/committee" },
  institutions: { method: "GET", route: "/api/mcp/tools/institutions" },
  // The committee's changes (services/agent-committee.ts). An
  // appointment names its record in the route: the appointment when its term
  // changes, else the post it is made in.
  appoint_to_committee: { method: "POST", route: "/api/mcp/tools/appoint_to_committee/[id]", id: ["appointment_id", "post_id"] },
  end_committee_appointment: { method: "POST", route: "/api/mcp/tools/end_committee_appointment/[id]", id: "appointment_id" },
  committee_posts: { method: "POST", route: "/api/mcp/tools/committee_posts/[id]", id: "post_id" },
} as const satisfies Record<string, McpToolRoute>;

export const ORGANISATION_KEY_ROUTES: Record<string, KeyRouteEntry> = {
  // The holders are named: each linked person counts toward the key's cap.
  "/api/mcp/tools/committee": peopleListed,
  "/api/mcp/tools/institutions": "ordinary",
  // 🛑 HELD: the committee page is public, and an executive post brings a
  // free event place.
  "/api/mcp/tools/appoint_to_committee/[id]": { POST: "ordinary" },
  "/api/mcp/tools/end_committee_appointment/[id]": { POST: "ordinary" },
  "/api/mcp/tools/committee_posts/[id]": { POST: { hold: "alone", what: "delete a committee post", risk: 3, where: "People, Committee", when: (body) => body.act === "delete" } },
};
