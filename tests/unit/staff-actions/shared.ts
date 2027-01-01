// What the staff actions no one area owns need (sign-in, keys, audit, Settings), by the service file that holds
// each (staff-actions-table.ts). Not a test file.

import { NOTHING, type Entry } from "./types.js";

export const SHARED_ACTIONS: Record<string, Record<string, Entry>> = {
  // A key's other uploads: each gates on the kind of upload it is asked for
  // (`assertUploadTarget`), so no one need names them.
  // The callers' own gates, passed before it runs.
  "photo-bin": { swapPhoto: "none" },
  "agent-uploads": { assertUploadTarget: "none", personPhotoCheck: "none", addPersonPhoto: "none", replacePersonPhoto: "none", removePhotoCheck: "none", removePersonPhoto: "none", eventUploadCheck: "none", addEventUpload: "none", journalPdfCheck: "none", uploadJournalPdf: "none" },
  "account": { changeOwnPassword: "self", getOwnProfile: "self", getOwnAccessNeeds: "self", getOwnLastDietary: "self", updateOwnProfile: "self", getAccountSummary: "self" },
  "agent-drafts": { assertDraftEvent: "event edit", createDraftEvent: "events part", updateDraftEvent: "event edit", publishDraftEvent: "event edit",
    assertDraftPage: "website edit", createDraftPage: "website edit", updateDraftPage: "website edit", publishDraftPage: "website edit" },
  "agent-changes": { assertLivePageChange: "website edit", changeLivePage: "website edit", assertAuthorRename: "journal edit", renameJournalAuthor: "journal edit",
    assertSystemEmailChange: "settings edit", changeSystemEmail: "settings edit", assertCloseDateChange: "journal edit", changeSubmissionsClose: "journal edit",
    assertTierChange: "People write", changeTierForKey: "People write" },
  "agent-record": { undoBefore: "none", recordAgentChange: "none", agentRuns: "self", undoAgentChange: "self", unseenAgentChanges: "self", markAgentChangesSeen: "self", droppedHolds: "self" },
  "agent-wide-changes": { assertCampaignSend: "emails edit", sendCampaignForKey: "emails edit", assertEventCancel: "event edit", cancelEventForKey: "event edit",
    assertErasureRequest: "People write", requestErasureForKey: "People write", assertRenewalApprovals: "person.ukcp-file edit", approveRenewalsForKey: "person.ukcp-file edit" },
  "api-key-guard": { screenKeyRequest: "none", refuseKeyRequest: "none", countPeopleRead: "none", overMinuteLimit: "none", refusalRecordable: "none" },
  "api-keys": { setAiAccess: ["person.signin edit", NOTHING, false], ownKeysState: "self", createApiKey: "self", deleteApiKey: "self", rollApiKey: "self", setApiKeyGrants: "self", setApiKeyPaused: "self", pauseKeys: "none",
    keysFor: ["superadmin", NOTHING], setAllKeysPaused: ["superadmin", false] },
  "audit": { resolveActor: "none", recordAudit: "none", recordAuditIn: "none", auditPage: "settings edit", assertActivityLogAccess: "settings edit" },
  "authz": { assertNotViaKey: "none", assertStaff: "none", assertSignedIn: "none", assertSuperadmin: "none", assertSection: "none", assertCan: "none" },
  "extensions": { listExtensions: "settings edit", setExtensionEnabled: "settings edit", setExtensionSecrets: "settings edit", setExtensionSettings: "settings edit" },
  "mailchimp-sync": { confirmHeldArchive: "settings edit" },
  "password-reset": { issueAdminResetLink: "person.signin edit", emailSignInLink: "none" },
  "portable-export": { exportPortableDatabase: "superadmin" },
  "required-actions": { requiredActionFor: "self" },
  "settings": { setSiteOffline: "settings edit", setSiteMode: "settings edit", assertSiteSwitch: "settings edit", getSettings: "settings edit", setJournalCallDefaults: "journal edit",
    setOfflineSections: "website edit", updateSettings: "settings edit", readPanelForKey: ["settings edit", "email"] },
  "staff-logins": { assertMayChangeStaffLogin: "none", assertMayEndStaffLogin: "none" },
  "staff-roles": { staffHolders: "superadmin" },
  "staff-notifications": { offeredTo: "none", ownStaffNotifications: "self", setOwnStaffNotifications: "self" },
  "two-factor": { twoFactorStatus: "self", verifyStepUp: "self", startEnrolment: "self", confirmEnrolment: "self", regenerateBackupCodes: "self", disableTwoFactor: "self",
    adminResetTwoFactor: "person.signin edit", staffApiNeedsTwoFactor: "none" },
};
