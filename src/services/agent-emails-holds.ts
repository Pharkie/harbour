import type { HoldEntry } from "./agent-holds.js";

// Emails' held tools (lib/mcp-tools/emails.ts): the check made before every call
// and its dry run (services/agent-holds.ts).

export const EMAILS_HOLDS: Record<string, HoldEntry> = {
  // Phase B (services/agent-changes.ts).
  "/api/mcp/tools/change_system_email": {
    check: async (actor, _id, body) => (await import("./agent-changes.js")).assertSystemEmailChange(actor, body),
  },
  // Phase C (services/agent-wide-changes.ts).
  "/api/mcp/tools/send_campaign/[id]": {
    check: async (actor, id, body) => (await import("./agent-wide-changes.js")).assertCampaignSend(actor, id, body),
  },
  // Phase 3a (services/agent-emails.ts).
  "/api/mcp/tools/delete_campaign_draft/[id]": {
    check: async (actor, id) => (await import("./agent-emails.js")).assertDraftDelete(actor, id),
  },
  "/api/mcp/tools/delete_template/[id]": {
    check: async (actor, id) => (await import("./agent-emails.js")).assertTemplateDelete(actor, id),
  },
  "/api/mcp/tools/cancel_send/[id]": {
    check: async (actor, id) => (await import("./agent-emails.js")).assertSendCancel(actor, id),
  },
  "/api/mcp/tools/resume_send/[id]": {
    check: async (actor, id) => (await import("./agent-emails.js")).assertSendResume(actor, id),
  },
  // A read that names everyone an email went to (risk 2).
  "/api/mcp/tools/campaign_recipients": {
    check: async (actor, _id, body) => (await import("./agent-emails.js")).assertRecipientsCall(actor, body),
  },
};
