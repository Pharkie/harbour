// Directory statistics — the shared vocabulary. Pure: no db, no env, no service
// imports, so the SSR account page, the service layer and the admin SPA all read
// one definition of what each number MEANS. Same reasoning as lib/facets.ts and
// MONEY_RULE in lib/reports.ts — the moment a second surface decides for itself
// what "an enquiry" is, two screens disagree about the same figure.
//
// The full design, and why none of this comes from Umami, is docs/directory-stats.md.

/**
 * THE ENQUIRY RULE — `sent` only.
 *
 * `directory_enquiries.outcome` distinguishes `sent` (the relay DELIVERED it)
 * from `email_dormant` (accepted while SES is switched off, so nothing left the
 * building). services/directory-enquiries.ts keeps them apart precisely so the
 * two "can never be confused after cut-over", and counting a dormant one here
 * would tell a member they received an enquiry that nobody ever sent them.
 *
 * On the beta this means the enquiry figure is zero, which is correct: no
 * enquiry has reached anybody. It starts working the day SES does.
 */
export const ENQUIRY_RULE = "Enquiries the relay actually delivered.";

/** Enquiry outcomes that count as an enquiry the member received. */
export const COUNTED_ENQUIRY_OUTCOMES = ["sent"] as const;

// ── The member's own figures ─────────────────────────────────────────────────

/**
 * What a member sees on their account page.
 *
 * `websiteClicks` is null when they have published no website — a zero would
 * read as "nobody clicked" rather than "there is nothing to click".
 */
export type OwnListingStats = {
  profileViews: number;
  websiteClicks: number | null;
  enquiries: number;
  /** ISO date these counters start from — the day the tables went in, or the
   *  start of the window, whichever is later. Null when nothing is recorded. */
  since: string | null;
};
