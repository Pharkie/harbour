// Email campaigns, sent in-house through SES. A campaign sends one message to
// an audience; each recipient gets a recipient row and a communication, and
// anyone who has opted out or is suppressed is skipped. Delivery and click
// stats fill in later from SES events.
//
// The service is split by seam into the modules beside it; this file is the
// door every caller imports from.
export {
  filterMemberIds,
  consentingPeople,
  consentingButListed,
  consentingPerson,
  type AudienceSummary,
  viewNarrowsNothing,
  mailableSharedViews,
  listAudiences,
  listReminderAudiences,
  listJournalCallAudiences,
  audienceRecipientsFor,
  liveViewReach,
} from "./campaigns-audience.js";
export {
  type CampaignSummary,
  listCampaigns,
  type CampaignRecipientRow,
  type CampaignView,
  getCampaign,
  exportCampaignRecipients,
} from "./campaigns-read.js";
export {
  type SendableCampaign,
  assertSendable,
  scheduleDigest,
  liveReach,
  audienceGrewTooMuch,
  scheduleCampaign,
  deleteCampaign,
  unscheduleCampaign,
  keyScheduledSends,
  cancelKeySends,
  haltKeySends,
} from "./campaigns-schedule.js";
export {
  campaignViewUrl,
  CAMPAIGN_IMAGE_TYPES,
  MAX_CAMPAIGN_IMAGE_BYTES,
  uploadCampaignImage,
  type SaveDraftInput,
  type CampaignDraft,
  type CallCampaign,
  callCampaignOf,
  changeDraftBlocks,
  saveDraft,
  getCampaignForEdit,
} from "./campaigns-drafts.js";
export {
  type TemplateSummary,
  type CampaignTemplate,
  listCampaignTemplates,
  getCampaignTemplate,
  saveCampaignTemplate,
  deleteCampaignTemplate,
} from "./campaigns-templates.js";
export {
  renderCampaignForView,
  type ComposeInput,
  previewCampaign,
  sendTestCampaign,
} from "./campaigns-preview.js";
export {
  runScheduledSend,
  sendCampaign,
  sendJournalCallCampaign,
  sendConferenceCallCampaign,
  pauseCampaign,
  resumeCampaign,
  cancelCampaign,
  cancelCountdown,
  startCampaignNow,
  type ActiveSend,
  activeSends,
  drainCampaign,
} from "./campaigns-send.js";
export {
  recordConversion,
  recordUnsubscribe,
} from "./campaigns-tracking.js";
