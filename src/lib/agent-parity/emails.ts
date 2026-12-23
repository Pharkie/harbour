// Emails' rows in the parity check (lib/agent-parity.ts, docs/agents-parity.md).
// Client-safe: pure data.

import type { AreaParity } from "./types.js";

export const EMAILS_PARITY: AreaParity = {
  agentTools: {
    "POST /api/campaigns/images": ["add_campaign_image"],
    "POST /api/campaigns": ["create_campaign_draft"],
    "POST /api/campaigns/[id]/schedule": ["send_campaign"],
    "POST /api/campaigns/[id]/send": ["send_campaign"],
    "GET /api/campaigns": ["list_campaigns", "email_audiences"],
    "GET /api/campaigns/active": ["list_campaigns"],
    "GET /api/campaigns/[id]/edit": ["get_campaign"],
    "GET /api/campaigns/templates": ["campaign_templates"],
    "GET /api/campaigns/templates/[id]": ["campaign_templates"],
    "GET /api/system-emails": ["system_emails"],
    "GET /api/system-emails/[key]": ["system_emails"],
    "GET /api/system-emails/[key]/copy": ["system_emails"],
    "PATCH /api/campaigns/[id]": ["update_campaign_draft", "change_campaign_block"],
    "DELETE /api/campaigns/[id]/schedule": ["stop_send"],
    "POST /api/campaigns/[id]/pause": ["stop_send"],
    "POST /api/campaigns/test": ["send_test_email"],
    "POST /api/system-emails/[key]/test": ["send_test_email"],
    "POST /api/campaigns/templates": ["save_template"],
    "GET /api/campaigns/[id]": ["get_campaign", "campaign_recipients"],
    "DELETE /api/campaigns/[id]": ["delete_campaign_draft"],
    "POST /api/campaigns/[id]/cancel": ["cancel_send", "stop_send"],
    "POST /api/campaigns/[id]/resume": ["resume_send"],
    "POST /api/campaigns/[id]/start-now": ["resume_send"],
    "POST /api/campaigns/[id]/recipients-export": ["campaign_recipients"],
    "DELETE /api/campaigns/templates/[id]": ["delete_template"],
    "PUT /api/system-emails/[key]/copy": ["change_system_email"],
    "DELETE /api/system-emails/[key]/copy": ["change_system_email"],
  },
  websiteOnly: {
    "POST /api/campaigns/preview": "The screen's own: the composer's preview",
  },
};
