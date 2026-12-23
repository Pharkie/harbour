// What Emails' staff actions need, by the service file that holds
// each (staff-actions-table.ts). Not a test file.

import type { Entry } from "./types.js";

export const EMAILS_ACTIONS: Record<string, Record<string, Entry>> = {
  "agent-emails": { assertDraftDelete: "emails edit", deleteDraftForKey: "emails edit", assertTemplateDelete: "emails edit", deleteTemplateForKey: "emails edit",
    assertSendCancel: "emails edit", cancelSendForKey: "emails edit", assertSendResume: "emails edit", resumeSendForKey: "emails edit", assertRecipientsCall: "emails read" },
  "campaigns-audience": { countPeopleByFilter: "people.list read", listAudiences: "emails read", listReminderAudiences: "events part + emails edit", listJournalCallAudiences: "journal edit" },
  "campaigns-read": { actorLabel: "none", listCampaigns: "emails read", getCampaign: "emails read", exportCampaignRecipients: "emails read" },
  "campaigns-drafts": { uploadCampaignImage: "emails edit", saveDraft: "emails edit", changeDraftBlocks: "emails edit", getCampaignForEdit: "emails read" },
  "campaigns-templates": { listCampaignTemplates: "emails read", getCampaignTemplate: "emails read", saveCampaignTemplate: "emails edit", deleteCampaignTemplate: "emails edit" },
  "campaigns-schedule": { scheduleCampaign: "emails edit", deleteCampaign: "emails edit", unscheduleCampaign: "emails edit" },
  "campaigns-send": { sendCampaign: "emails edit", sendJournalCallCampaign: "journal edit", sendConferenceCallCampaign: "event edit", pauseCampaign: "emails edit", resumeCampaign: "emails edit",
    cancelCampaign: "emails edit", cancelCountdown: "emails edit", startCampaignNow: "emails edit", activeSends: "emails read" },
  "campaigns-preview": { previewCampaign: "emails read", sendTestCampaign: "emails edit" },
  "scheduled-emails": { syncCalls: "none", addCall: "none", updateCall: "none", removeCall: "none" },
  "system-emails": { listSystemEmails: "settings edit", systemEmailFactsByKey: "settings edit", getSystemEmailPreview: "settings edit", sendSystemEmailTest: "settings edit", getEditableEmail: "settings edit",
    setSystemEmailOverride: "settings edit", resetSystemEmailOverride: "settings edit", assertSystemEmailAccess: "settings edit" },
};
