// The FILING axis, as staff see it in People (design Rev B §33, §37–38).
//
// Pure and client-safe (docs/conventions.md, shared vocabulary): the People list
// renders its facet from these rows and decides each row with
// `passesFilingFilter`, so the labels, the counts and the hiding cannot drift apart.

/**
 * 🛑 THIS UNION IS A STORED TOKEN, NOT A LABEL. Read `FILING_LABEL` below
 * before changing a member of it.
 *
 * `"Lapsed"` is persisted in `saved_views.filter` (jsonb): the system saved
 * view's filter is `{"filing":["Lapsed"]}` (migration 0119), and views staff
 * save hold the same token. Renaming it would be a data migration over stored
 * JSON, so the token stays and only the rendered word differs.
 */
export type FilingBucket = "Current" | "Lapsed" | "Archived";

export const FILING_BUCKETS: FilingBucket[] = ["Current", "Lapsed", "Archived"];

/**
 * Token → the word staff actually read. THE ONLY PLACE THE FILING AXIS IS PUT
 * INTO ENGLISH; never render a `FilingBucket` directly.
 *
 * "Former member", not the token's "Lapsed": a person whose membership has
 * ended shows status "Former member" (`member-status.ts`), and a bucket named
 * anything else puts two words for one idea side by side. No qualifier: the
 * buckets are mutually exclusive and Archived sits directly beneath.
 *
 * "Former member" here means former AND NOT YET ARCHIVED; Archived is its own
 * bucket and must not blur into this one.
 */
export const FILING_LABEL: Record<FilingBucket, string> = {
  Current: "Current",
  Lapsed: "Former member",
  Archived: "Archived",
};

export const FILING_HINT: Record<FilingBucket, string> = {
  Current: "Holding a membership now",
  Lapsed: "Membership ended, not yet filed away — renewals to chase",
  Archived: "Filed away. Out of Find a therapist and every mailing; the record is kept in full",
};

/**
 * Which bucket a person falls in, from BOTH axes.
 *
 * Membership status and filing state answer different questions (§33): "former"
 * is derived the moment a membership lapses, archived is a filing decision taken
 * two years later. Somebody who lapsed last week is a former member and should
 * not be archived for two years; collapsing them would erase the gap the
 * auto-archive job exists to fill.
 *
 * Returns null for people who hold no membership at all (event attendees,
 * contacts). They are not on this axis and the facet must not claim them.
 */
export function filingBucketOf(input: { membershipStatus: string; filingState?: string | null }): FilingBucket | null {
  if (input.filingState === "archived") return "Archived";
  if (input.membershipStatus === "Active" || input.membershipStatus === "Pending") return "Current";
  // The token is "Lapsed"; staff see FILING_LABEL["Lapsed"], "Former member",
  // the same phrase as the status above it.
  if (input.membershipStatus === "Former member") return "Lapsed";
  return null;
}

/**
 * Should this row show, given the ticked filing options?
 *
 * Two rules, and the second is where design's own rules collide:
 *
 *  1. ARCHIVED IS HIDDEN BY DEFAULT (§29). People is a working list, and
 *     somebody filed away two years ago should not be in the way of the person
 *     you are looking for. Ticking "Archived" brings them back, so the hiding is
 *     visible and undoable rather than a silent omission.
 *
 *  2. AN OPEN ERASURE REQUEST OVERRIDES THAT DEFAULT. Logging a request archives
 *     the record immediately (§30) — so without this, the due chip, which exists
 *     precisely so a statutory deadline "cannot live in somebody's inbox", would
 *     never appear on the screen it was specified for. A record with an open
 *     request is not filed away and finished; it is an outstanding obligation
 *     with a clock on it, and it belongs in the working list until somebody
 *     records the request as discharged.
 *
 * An explicit tick always filters normally — the override applies only to the
 * default, so staff can still ask for exactly "Archived" and get it.
 */
export function passesFilingFilter(bucket: FilingBucket | null, selected: readonly FilingBucket[], hasOpenErasure = false): boolean {
  if (selected.length === 0) return bucket !== "Archived" || hasOpenErasure;
  return bucket !== null && selected.includes(bucket);
}
