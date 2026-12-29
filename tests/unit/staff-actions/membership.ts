// What Membership's staff actions need, by the service file that holds
// each (staff-actions-table.ts). Not a test file.

import type { Entry } from "./types.js";

export const MEMBERSHIP_ACTIONS: Record<string, Record<string, Entry>> = {
  "accreditation-files": { uploadOwnCpdEvidence: "self", removeOwnCpdEvidence: "self", getCpdEvidenceFile: "self", uploadOwnInsuranceEvidence: "self",
    removeOwnInsuranceEvidence: "self", getInsuranceEvidenceFile: "self", uploadOwnReflection: "self", removeOwnReflection: "self" },
  "accreditation-member": { loadOwnSubmission: "self", canRenewOwnUkcpRegistration: "self", getOwnUkcpRound: "self", getOwnUkcpRegister: "self", getOwnAccreditation: "self",
    listOwnAccreditationYears: "self", startOwnAccreditation: "self", deleteOwnAccreditation: "self", updateOwnAccreditation: "self",
    addOwnCpdEntry: "self", deleteOwnCpdEntry: "self", setOwnSummaryYear: "self", removeOwnSummaryYear: "self" },
  "accreditation-officer": { getSubmissionForMember: "person.ukcp-file read", getSubmissionForMemberYear: "person.ukcp-file read", ukcpFileHolder: "person.ukcp-file read",
    listSubmissionsForMember: "person.ukcp-file read", listSubmissionsForReview: "person.ukcp-file read", approveSubmissions: "person.ukcp-file edit",
    reviewSubmission: "person.ukcp-file edit", payRegistrationFee: "person.ukcp-file edit", addAdminItem: "person.ukcp-file edit",
    deleteAdminItem: "person.ukcp-file edit", getAdminItemFile: "self" },
  "accreditation-submit": { submitOwnAccreditation: "self", startRegistrationFeePayment: "self" },
  "accreditation-supervision": { requestSupervisorConfirmation: "person.ukcp-file edit", listSupervisionConfirmationsGiven: "person.ukcp-file read", addOwnSupervision: "self",
    updateOwnSupervision: "self", deleteOwnSupervision: "self", requestOwnSupervisorConfirmation: "self", uploadOwnSupervisionConfirmation: "self",
    removeOwnSupervisionConfirmation: "self", getSupervisionConfirmationFile: "self" },
  "agent-membership-changes": { assertAutoRenewalOff: "People write", autoRenewalOffForKey: "People write", assertRenewalQuery: "person.ukcp-file edit", renewalQueryForKey: "person.ukcp-file edit" },
  "agent-membership-renewals": { assertFreeYearDecision: "People write", freeYearForKey: "People write", assertRenewalItem: "person.ukcp-file edit", renewalItemForKey: "person.ukcp-file edit" },
  // The payments list's gate and filters, before its hold and in the tool.
  "mcp-membership": { assertPaymentsCall: "money read" },
  "donations": { createDonationCheckout: "self", listContributions: "money read", listContributionsForPerson: "person.payments read + person.donations read",
    getContribution: "person.payments read + person.donations read", exportPayments: "money read" },
  "free-year": { declineFreeYear: "person.membership edit", reviewApplication: "person.membership read", approveFreeYear: "person.membership edit" },
  "gift-aid": { giftAidAskFor: "self", declarantDetailsReady: "self", declareGiftAid: "self", giftAidTotals: "money read", giftAidClaimsView: "money read",
    giftAidSchedule: "money read", giftAidScheduleToRecord: "money edit", fileGiftAidClaim: "money edit", removeGiftAidClaim: "money edit", declarationOn: "money read" },
  "member-wizard": { wizardShapeFor: "self", nextWizardHref: "self", resolveWizardStep: "self", applyPendingListingOptIn: "self", wizardCompleteness: "self", renewEntry: "self" },
  "membership-check": { isCurrentMember: "none", isCurrentStudentMember: "none" },
  "membership-tier-history": { recordTierChange: "none" },
  "membership-tiers": { listAdminTiers: "People read", tiersScreenState: "People read", createTier: "settings edit", updateTier: "settings edit", reorderTiers: "settings edit" },
  "membership": { startJoin: "self", setOwnAutoRenewal: "self", ownBillingPortalUrl: "self", ownCardCaptureUrl: "self", ownRenewalFacts: "self", claimOwnCardSetup: "self",
    changeMembershipTier: "person.membership edit", turnOffAutoRenewalForMember: "person.membership edit", getStudentCheck: "self", answerStudentCheck: "self", applyStudentTierMove: "self" },
  // The transaction helper is internal to the already gated move and settlement.
  "pending-tier-move": { applyPendingTierMove: "none", applyPendingTierMoveInTransaction: "none", cancelPendingTierMove: "person.membership edit", applyPendingTierMoveNow: "person.membership edit" },
  "refund-settle": { markRefundSettled: "money edit", changeRefundSettled: "money edit" },
  "reflection": { getReflectionFile: "self" },
  "stripe-refunds": { refundContribution: "none", recordRefundAudit: "none" },
  "notification-roles": { notificationAccess: "staff" },
  // Eligibility returns null to everyone without the grant. Only an authorised
  // update can execute a job. Both gates are exercised in notifications.integration.
  "notification-refunds": { notificationRefund: "none" },
  "notifications": { listNotifications: "staff", updateNotification: "notification holder" },
  "tier-archive": { planTierArchive: "settings edit", archiveTier: "settings edit", restoreTier: "settings edit" },
};
