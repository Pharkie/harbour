// CPD vocabulary — the 8 activity types in two categories (types 1–4 = A,
// 5–8 = B, per the Society's CPD spreadsheet) and the registration minimums: a
// single COMBINED annual floor (not per-category), a rolling 5-year total, and
// the two client-and-supervision-hours minimums the same renewal is judged against.
// Pure and client-safe (see docs/conventions.md, "Shared vocabulary lives in client-safe `lib/`"): the
// accreditation service re-exports these, and the admin island derives its
// event-CPD picker options from the same rows.

export const CPD_ACTIVITY_TYPES: { type: number; category: "A" | "B"; label: string }[] = [
  { type: 1, category: "A", label: "Education & training (recognised courses)" },
  { type: 2, category: "A", label: "Conferences & seminars (educative)" },
  { type: 3, category: "A", label: "Internal training programmes" },
  { type: 4, category: "A", label: "Imparting knowledge (writing, teaching, papers)" },
  { type: 5, category: "B", label: "Contributing to the profession / community" },
  { type: 6, category: "B", label: "Research & developing new ideas/models" },
  { type: 7, category: "B", label: "Written reflection & reading" },
  { type: 8, category: "B", label: "Clinical supervision (above the minimum)" },
];

export const CPD_MIN_ANNUAL = 25;
export const CPD_MIN_FIVE_YEAR = 250;

/**
 * The two hours minimums for a registration year (docs/cpd-requirements.md §2).
 * Both are judged on one measure, `clientSupervisionHours` below.
 *
 * UKCP's floor: a renewal under it cannot be submitted, and the member is sent
 * to the Registration Officer.
 */
export const CLIENT_SUPERVISION_HOURS_FLOOR = 50;

/** The Society's minimum: a renewal under it submits, with a warning to the member
 *  on the Hours step and to the officer on the renewal screen. */
export const CLIENT_SUPERVISION_HOURS_MIN = 160;

/**
 * Client plus supervision hours for the year: every figure on the Hours step,
 * private and institutional client hours, supervision provided to others, and
 * peer or group supervision. A supervisor's own block (`supervision_arrangements
 * .total_hours`) is not in it: it is a separate step, and its hours run over the
 * arrangement's dates rather than the registration year.
 */
export const clientSupervisionHours = (h: {
  privateClient: number;
  institutionalClient: number;
  privateSupervisionProvided: number;
  privateSupervisionPeer: number;
}): number => Math.round((h.privateClient + h.institutionalClient + h.privateSupervisionProvided + h.privateSupervisionPeer) * 10) / 10;

/** "A1: Education & training (recognised courses)" is the same prefixed form the
 *  member renewal form renders, for pickers that show the flat list. */
export const CPD_TYPE_OPTIONS: { type: number; label: string }[] = CPD_ACTIVITY_TYPES.map((a) => ({
  type: a.type,
  label: `${a.category}${a.type}: ${a.label}`,
}));

// ── The certificate's vocabulary ─────────────────────────────────────────────
// The CPD certificate prints the category (design Rev B §21). It lives here
// rather than in services/cpd-certificates.ts because the eight activities are
// named above, and two label maps for one set of things would let the event
// picker and the certificate disagree.

/** UKCP's CPD categories as they print — "A2", "B7". */
export type CpdCategory = "A1" | "A2" | "A3" | "A4" | "B5" | "B6" | "B7" | "B8";

/**
 * `events.cpd_activity_type` (integer 1–8) → the printed category.
 * Derived from CPD_ACTIVITY_TYPES rather than hand-listed, so a change to the
 * A/B split above cannot leave this behind. Null/out-of-range → null, which is
 * the "not CPD-applicable" case and means the certificate omits the line.
 */
export const CPD_CATEGORY_OF_TYPE = (type: number | null | undefined): CpdCategory | null => {
  const a = CPD_ACTIVITY_TYPES.find((x) => x.type === type);
  return a ? (`${a.category}${a.type}` as CpdCategory) : null;
};

/**
 * The SHORT label the certificate prints, not the full guidance wording above.
 * "Clinical supervision (above the minimum)" is set at 9.5pt on a printed page
 * that somebody files for six years; the full definitions stay on the website,
 * which is where a person deciding what to claim should be reading them.
 */
export const CPD_CATEGORY_LABEL: Record<CpdCategory, string> = {
  A1: "education & training",
  A2: "conferences & seminars",
  A3: "internal training programmes",
  A4: "imparting knowledge",
  B5: "contribution to the profession",
  B6: "research & new models",
  B7: "written reflection",
  B8: "clinical supervision",
};
