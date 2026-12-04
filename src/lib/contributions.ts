// The money vocabulary: what a payment IS, in the words the office uses.
//
// Client-safe on purpose: the Payments money list is an admin island and cannot
// import `src/services/**` (src/admin/CLAUDE.md), so the canonical copy lives
// here and the service re-exports it.
//
// 🛑 THIS IS NOT THE ONLY LABEL MAP OVER `contribution_type`, and the others are
// deliberately different words rather than drift. Before adding a fifth, check
// whether one of these is the register you want:
//
//   CONTRIBUTION_LABELS  (here)                 an admin ledger row: "Membership"
//   CONTRIBUTION_TYPE_LABELS (lib/reports.ts)   a report row heading, plural:
//                                               "Membership subscriptions"
//   CONTRIB_NOUN (services/members-history.ts)  a member's history line:
//                                               "Membership payment"
//   ACTIVITY_NOUN (services/account.ts)         the member's own account page
//   PRODUCT_NAME (services/stripe.ts)           what the payer sees at the till:
//                                               "<short name> membership"
//
// A ledger row is read beside a date and an amount, so it is the short noun.

/** Every value of the `contribution_type` pg enum. Guarded against the schema by
 *  tests/unit/contributions.test.ts — a seventh type added to the enum without a
 *  label and a kind here fails the build rather than appearing as a raw string
 *  in one list and under no filter at all in the other. */
export const CONTRIBUTION_TYPES = [
  "subscription",
  "registration_fee",
  "donation",
  "event_ticket",
  "article_purchase",
  "issue_purchase",
] as const;

export type ContributionType = (typeof CONTRIBUTION_TYPES)[number];

export const isContributionType = (s: string): s is ContributionType => (CONTRIBUTION_TYPES as readonly string[]).includes(s);

/** One ledger row's label: a short noun, read beside a date and an amount. */
export const CONTRIBUTION_LABELS: Record<ContributionType, string> = {
  subscription: "Membership",
  registration_fee: "Registration fee",
  donation: "Donation",
  event_ticket: "Event ticket",
  article_purchase: "Article purchase",
  issue_purchase: "Issue purchase",
};

export const contributionLabel = (type: string): string => (isContributionType(type) ? CONTRIBUTION_LABELS[type] : type);

/**
 * The KIND facet on the Payments money list, and the chips on the member
 * record's ledger: the same four groups, because they answer the same question
 * on two screens. Membership (a subscription and the registration fee that
 * comes with it are one thing to whoever is looking), Donations, Events and
 * Journal, the words the member record's `LEDGER_KINDS` and History chips use.
 *
 * A kind groups TYPES rather than being one, which is the whole point of it:
 * `subscription` and `registration_fee` are two rows of the same fact.
 */
export const MONEY_KINDS: { key: MoneyKind; label: string; types: readonly ContributionType[] }[] = [
  { key: "membership", label: "Membership", types: ["subscription", "registration_fee"] },
  { key: "donation", label: "Donations", types: ["donation"] },
  { key: "events", label: "Events", types: ["event_ticket"] },
  { key: "journal", label: "Journal", types: ["article_purchase", "issue_purchase"] },
];

export type MoneyKind = "membership" | "donation" | "events" | "journal";

export const MONEY_KEYS: MoneyKind[] = ["membership", "donation", "events", "journal"];

export const isMoneyKind = (s: string): s is MoneyKind => (MONEY_KEYS as string[]).includes(s);

const KIND_OF: Record<ContributionType, MoneyKind> = {
  subscription: "membership",
  registration_fee: "membership",
  donation: "donation",
  event_ticket: "events",
  article_purchase: "journal",
  issue_purchase: "journal",
};

/** Which kind a contribution type belongs to, or null for a type this build has
 *  no vocabulary for. Null rather than a silent default: a row that falls into
 *  "Membership" because nobody classified it is worse than one that falls into
 *  no filter and can still be seen unfiltered. */
export const moneyKindOf = (type: string): MoneyKind | null => (isContributionType(type) ? KIND_OF[type] : null);

/**
 * 🛑 THE MONEY RULE, applied to one row. Net = settled minus refunded, where
 * settled is `succeeded` OR `refunded` and pending/failed are worth nothing.
 * The browser's totals use this rather than "sum of succeeded", which a
 * partial refund makes wrong (docs/reports.md; tests/unit/contributions.test.ts
 * and tests/integration/money-rule.integration.test.ts).
 *
 * Statuses arrive here as the DISPLAY strings ("Succeeded"), because the rows
 * this runs over are the ones on screen. Compared case-insensitively so it is
 * right whichever side calls it.
 */
export function netPennies(row: { amountPennies: number; refundedPennies: number | null; status: string }): number {
  const status = row.status.toLowerCase();
  if (status !== "succeeded" && status !== "refunded") return 0;
  return row.amountPennies - (row.refundedPennies ?? 0);
}
