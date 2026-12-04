// UKCP registration-submission status — shared between the member's account view
// and the admin renewal view. The tag colours are shared here (one source); the
// LABELS intentionally differ by audience — softer member-facing wording vs blunt
// staff wording — so the two label maps are co-located, making that difference
// explicit rather than accidental drift. Pure (no DB/env).

export const REG_STATUS_TAG: Record<string, string> = {
  draft: "tag-warn",
  submitted: "tag",
  approved: "tag-good",
  queried: "tag-warn",
};

// Member-facing (the account page).
export const REG_STATUS_LABEL_MEMBER: Record<string, string> = {
  draft: "Draft",
  submitted: "Submitted",
  approved: "Approved",
  queried: "Queried",
};

// Staff-facing (the admin renewal view): the literal status.
export const REG_STATUS_LABEL_STAFF: Record<string, string> = {
  draft: "Draft",
  submitted: "Submitted",
  approved: "Approved",
  queried: "Queried",
};
