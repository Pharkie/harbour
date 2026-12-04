// The annual Society/UKCP registration renewal (see docs/cpd-requirements.md):
// insurance, client + supervision hours, CPD by category, declarations, and
// per-supervisor sign-off. Admin reads/manages the submission; the supervisor
// confirmation endpoints are token-gated (no login).

// CPD vocabulary (types, categories, minimums) is client-safe shared vocabulary,
// so the canonical copy lives in lib/cpd.ts; re-exported here so service-side
// callers keep importing it from the accreditation service.
import {
  CLIENT_SUPERVISION_HOURS_FLOOR,
  CLIENT_SUPERVISION_HOURS_MIN,
  CPD_ACTIVITY_TYPES,
  CPD_MIN_ANNUAL,
  CPD_MIN_FIVE_YEAR,
  clientSupervisionHours,
} from "../lib/cpd.js";

export { CLIENT_SUPERVISION_HOURS_FLOOR, CLIENT_SUPERVISION_HOURS_MIN, CPD_ACTIVITY_TYPES, CPD_MIN_ANNUAL, CPD_MIN_FIVE_YEAR, clientSupervisionHours };

// The registration CYCLE is the same kind of thing — pure rules the member's
// page, the reminder job, the officer's queue and the e2e suite all have to agree
// on. Canonical copy in lib/registration-cycle.ts (no db, no env), re-exported
// here so every existing caller keeps importing it from this service.
import {
  currentRegistrationYear,
  isCycleFinished,
  isStartableRegistrationYear,
  periodLabel,
  startableRegistrationYears,
  submittableRegistrationYear,
} from "../lib/registration-cycle.js";

export {
  currentRegistrationYear,
  isCycleFinished,
  isStartableRegistrationYear,
  periodLabel,
  startableRegistrationYears,
  submittableRegistrationYear,
};

// The service is split by seam into the modules beside it; this file is the
// door every caller imports from.
export {
  type AccreditationView,
  type AdminItemView,
  type ChecklistItem,
  type CpdEntryView,
  type CpdTotals,
  type DeclarationView,
  type ReviewView,
  submissionChecklist,
  type SupervisionConfirmationGiven,
  type SupervisionView,
} from "./accreditation-view.js";
export {
  type AccreditationPatch,
  addOwnCpdEntry,
  canRenewOwnUkcpRegistration,
  deleteOwnAccreditation,
  deleteOwnCpdEntry,
  followKindCorrection,
  followRoundCorrection,
  getOwnAccreditation,
  getOwnUkcpRegister,
  getOwnUkcpRound,
  listOwnAccreditationYears,
  removeOwnSummaryYear,
  setOwnSummaryYear,
  startOwnAccreditation,
  updateOwnAccreditation,
} from "./accreditation-member.js";
export {
  CPD_EVIDENCE_TYPES,
  type EvidenceUploadResult,
  getCpdEvidenceFile,
  getInsuranceEvidenceFile,
  MAX_CPD_EVIDENCE_BYTES,
  removeOwnCpdEvidence,
  removeOwnInsuranceEvidence,
  removeOwnReflection,
  type RenewalUpload,
  renewalUploadRefusal,
  uploadOwnCpdEvidence,
  uploadOwnInsuranceEvidence,
  uploadOwnReflection,
} from "./accreditation-files.js";
export {
  addOwnSupervision,
  confirmByToken,
  deleteOwnSupervision,
  getClaimByToken,
  getSupervisionConfirmationFile,
  listSupervisionConfirmationsGiven,
  removeOwnSupervisionConfirmation,
  requestOwnSupervisorConfirmation,
  requestSupervisorConfirmation,
  type SupervisorClaim,
  updateOwnSupervision,
  uploadOwnSupervisionConfirmation,
} from "./accreditation-supervision.js";
export {
  addAdminItem,
  type AdminItemInput,
  approveSubmissions,
  type CpdYearSummary,
  deleteAdminItem,
  getAdminItemFile,
  getSubmissionForMember,
  getSubmissionForMemberYear,
  listSubmissionsForMember,
  listSubmissionsForReview,
  OWN_RENEWAL_REFUSED,
  payRegistrationFee,
  type ReviewDecision,
  type ReviewQueueItem,
  reviewSubmission,
  ukcpFileHolder,
} from "./accreditation-officer.js";
export {
  feeOwed,
  sendSubmissionReceipt,
  startRegistrationFeePayment,
  submitBlockers,
  submitOwnAccreditation,
  submitPaidAccreditation,
  type SubmitResult,
} from "./accreditation-submit.js";
