// Emails' tools (services/mcp-emails.ts): campaigns and system emails. The
// route each call is screened as, and how the key's route table treats it
// (lib/api-key-routes.ts). Client-safe.

import { aloneOf, peopleListed, type KeyRouteEntry, type McpToolRoute } from "../api-key-rules.js";

export const EMAILS_TOOLS = {
  // An image into a draft, from an upload.
  add_campaign_image: { method: "POST", route: "/api/mcp/tools/add_campaign_image/[id]", id: "campaign_id" },
  change_campaign_block: { method: "POST", route: "/api/mcp/tools/change_campaign_block/[id]", id: "campaign_id" },
  email_audiences: { method: "GET", route: "/api/mcp/tools/email_audiences" },
  // Reads: the campaigns, one campaign, the saved templates.
  list_campaigns: { method: "GET", route: "/api/mcp/tools/list_campaigns" },
  get_campaign: { method: "GET", route: "/api/mcp/tools/get_campaign" },
  campaign_templates: { method: "GET", route: "/api/mcp/tools/campaign_templates" },
  create_campaign_draft: { method: "POST", route: "/api/mcp/tools/create_campaign_draft" },
  // Phase B: a system email's wording (services/agent-changes.ts).
  system_emails: { method: "GET", route: "/api/mcp/tools/system_emails" },
  change_system_email: { method: "POST", route: "/api/mcp/tools/change_system_email" },
  // Phase C: many people (services/agent-wide-changes.ts).
  send_campaign: { method: "POST", route: "/api/mcp/tools/send_campaign/[id]", id: "campaign_id" },
  // Phase 2: ordinary writes. A saved template is its own record each time
  // (lib/api-key-limits.ts CREATE_ROUTES), as one tool creates and changes.
  update_campaign_draft: { method: "POST", route: "/api/mcp/tools/update_campaign_draft/[id]", id: "campaign_id" },
  stop_send: { method: "POST", route: "/api/mcp/tools/stop_send/[id]", id: "campaign_id" },
  send_test_email: { method: "POST", route: "/api/mcp/tools/send_test_email" },
  save_template: { method: "POST", route: "/api/mcp/tools/save_template" },
  // Email settings, read only.
  email_settings: { method: "GET", route: "/api/mcp/tools/email_settings" },
  // Phase 3a: each through the screen's own service (services/agent-emails.ts).
  delete_campaign_draft: { method: "POST", route: "/api/mcp/tools/delete_campaign_draft/[id]", id: "campaign_id" },
  delete_template: { method: "POST", route: "/api/mcp/tools/delete_template/[id]", id: "template_id" },
  cancel_send: { method: "POST", route: "/api/mcp/tools/cancel_send/[id]", id: "campaign_id" },
  resume_send: { method: "POST", route: "/api/mcp/tools/resume_send/[id]", id: "campaign_id" },
  campaign_recipients: { method: "GET", route: "/api/mcp/tools/campaign_recipients" },
} as const satisfies Record<string, McpToolRoute>;

export const EMAILS_KEY_ROUTES: Record<string, KeyRouteEntry> = {
  "/api/mcp/tools/add_campaign_image/[id]": { POST: "ordinary" },
  "/api/mcp/tools/change_campaign_block/[id]": { POST: "ordinary" },
  // The audiences by name and size: no one's details.
  "/api/mcp/tools/email_audiences": "ordinary",
  // Campaigns by subject, audience and figures: who one went to is
  // campaign_recipients.
  "/api/mcp/tools/list_campaigns": "ordinary",
  "/api/mcp/tools/get_campaign": "ordinary",
  "/api/mcp/tools/campaign_templates": "ordinary",
  // A draft email, sent by nobody: a person sends or schedules it in Harbour.
  "/api/mcp/tools/create_campaign_draft": { POST: "ordinary" },
  "/api/mcp/tools/system_emails": "ordinary",
  // Its words go out in the next automatic email, with no time to review them.
  "/api/mcp/tools/change_system_email": { POST: aloneOf("change the wording of the emails Harbour sends by itself", 1, "Emails, System emails") },
  "/api/mcp/tools/send_campaign/[id]": { POST: aloneOf("send or schedule an email", 2, "Emails, on the email") },
  // A draft changed, still sent by nobody; a send stopped, which a person
  // resumes or sends again in Harbour.
  "/api/mcp/tools/update_campaign_draft/[id]": { POST: "ordinary" },
  "/api/mcp/tools/stop_send/[id]": { POST: "ordinary" },
  // To the key owner's own address alone: the tool takes no address.
  "/api/mcp/tools/send_test_email": { POST: "ordinary" },
  "/api/mcp/tools/save_template": { POST: "ordinary" },
  // The sender's name and address, and the send delay: no one named.
  "/api/mcp/tools/email_settings": "ordinary",
  // 🛑 HELD: gone for good, with nobody looking at the record (risk 3).
  "/api/mcp/tools/delete_campaign_draft/[id]": { POST: aloneOf("delete an email draft", 3, "Emails, on the email") },
  "/api/mcp/tools/delete_template/[id]": { POST: aloneOf("delete an email template", 3, "Emails, Templates") },
  "/api/mcp/tools/cancel_send/[id]": { POST: aloneOf("cancel an email's send", 3, "Emails, on the email") },
  // 🛑 HELD: it sends email to everyone still waiting for it (risk 2).
  "/api/mcp/tools/resume_send/[id]": { POST: aloneOf("resume an email's send", 2, "Emails, on the email") },
  // 🛑 HELD: it names everyone the email went to (risk 2; , each
  // counted toward the key's hourly cap on people.
  "/api/mcp/tools/campaign_recipients": peopleListed,
};
