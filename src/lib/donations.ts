// The funds a donation can be made to. Pure (no db/env) so the public pages, the
// API route and the admin ledger all name them the same way.
//
// A closed union plus a `Record<DonationFund, …>`, the same shape as the system
// email and report catalogues: adding a key without a definition, or a definition
// without a key, is a compile error rather than a fund that silently renders as
// its own slug.

import { BURSARY_NAME } from "./org.js";

export const DONATION_FUNDS = ["general", "bursary"] as const;
export type DonationFund = (typeof DONATION_FUNDS)[number];

export const isDonationFund = (s: string): s is DonationFund => (DONATION_FUNDS as readonly string[]).includes(s);

export type DonationFundDef = {
  key: DonationFund;
  /** Shown on receipts, the admin ledger and the Sales report. */
  label: string;
  /** Where a gift to this fund is made. */
  path: string;
};

export const DONATION_FUND: Record<DonationFund, DonationFundDef> = {
  // The default for an unqualified "Donate". A gift to the Society, spent on what
  // the Society does; deliberately NOT the bursary, which is a specific memorial
  // fund people give to on purpose.
  general: { key: "general", label: "General fund", path: "/donate" },
  bursary: { key: "bursary", label: `${BURSARY_NAME} Fund`, path: "/bursary" },
};

/** What a single gift may be. A floor because a 30p donation costs more in card
 *  fees than it gives; a ceiling as a typo guard, not a policy — a donor who wants
 *  to give more can be invoiced. Here rather than in the service because the
 *  booking form validates against the same numbers before it posts. */
export const MIN_DONATION_PENNIES = 100; // £1
export const MAX_DONATION_PENNIES = 1_000_000; // £10,000

/** The page a gift to this fund is made on, used for the Stripe return URLs. */
export const donationFundPath = (fund: DonationFund): string => DONATION_FUND[fund].path;
export const donationFundLabel = (fund: string): string => (isDonationFund(fund) ? DONATION_FUND[fund].label : fund);
