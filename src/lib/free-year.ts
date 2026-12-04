/**
 * A free first year, from the application to the grant.
 *
 * 🛑 IT GIVES NOTHING UNTIL IT IS CHECKED. Joining creates a
 * PENDING membership; a link confirms the email address; the membership
 * secretary approves it from People, seeing what the applicant said they are
 * studying; and only on approval do the free year's dates start and the journal
 * and the directory open.
 *
 * Without the check, four anonymous requests with a throwaway address would buy
 * the whole of "member" — the members-only archive, the journal paywall, the
 * members' ticket rate and a listing on the public Find a therapist page — on a
 * self-declared "student" and an unverified email address.
 *
 * Client-safe, and that is the point of the file: the People list, the member
 * record and the join pages all have to name the same stage, and
 * `src/admin/data.ts` cannot import `src/services/**` (src/admin/CLAUDE.md). The
 * canonical copy therefore sits here rather than being hand-written on each
 * side.
 */

/**
 * Where an application has got to.
 *
 * 🛑 DERIVED, NOT STORED. There is no `introductory_stage` column, deliberately:
 * the stage is exactly the four facts this function reads, and a summary column
 * can disagree with what it summarises. That is how two screens start answering
 * the same question differently — the failure `STORED_STATUS_LABEL` and
 * `liveMembership` both exist to stop.
 */
export type FreeYearStage = "awaiting_verification" | "awaiting_approval" | "granted" | "declined";

export type FreeYearFacts = {
  introductoryAppliedAt: Date | null;
  introductoryApprovedAt: Date | null;
  introductoryDeclinedAt: Date | null;
  /** `members.email_verified_at`. */
  emailVerifiedAt: Date | null;
  /** `memberships.status`. Read for the two WAITS only — see the function. */
  status: string | null;
};

/** Null for every membership that is not a free-year application — which is all
 *  of them but a handful. */
// 🛑 `memberships.status` DECIDES THE TWO WAITS AND NOTHING ELSE, and the
// asymmetry is the point. A decided application — granted or declined — is a
// claim about HISTORY, so the status must not reach it: a granted year lapses
// and the office cancels one, and reading the column there would make a lapsed
// free-year member stop reading as "granted".
//
// The two waits are the opposite kind of claim. They say somebody is IN A QUEUE,
// and only a `pending` row is: an applicant who pays instead — a stale tab, a
// hand-made POST — has the same `introductory_applied_at` on a row the Stripe
// webhook has flipped to `active` with a subscription on it. Reading that as a
// wait would show "Awaiting approval" over a membership that has been bought
// and paid for, and invite the office to approve a paid year as a free one.
export function freeYearStage(f: FreeYearFacts): FreeYearStage | null {
  if (f.introductoryAppliedAt == null) return null;
  // Approval outranks a decline, so an office that changes its mind lands on the
  // right answer: `approveFreeYear` clears the refusal, and if the two ever
  // disagreed the member holding a granted year is the fact that matters.
  if (f.introductoryApprovedAt != null) return "granted";
  if (f.introductoryDeclinedAt != null) return "declined";
  if (f.status !== "pending") return null;
  return f.emailVerifiedAt == null ? "awaiting_verification" : "awaiting_approval";
}

/** What staff read. The member-facing sentences are written where they are
 *  shown, because they address the applicant rather than describe a row. */
export const FREE_YEAR_STAGE_LABEL: Record<FreeYearStage, string> = {
  awaiting_verification: "Awaiting email confirmation",
  awaiting_approval: "Awaiting approval",
  granted: "Free first year",
  declined: "Application declined",
};

/**
 * Is this application in the membership secretary's queue?
 *
 * The People facet and the record's Approve action ask the same question, so it
 * is one function. Awaiting VERIFICATION is deliberately not in the queue: there
 * is nothing for the office to do until the applicant has proved the address is
 * theirs, and a queue that filled up with unconfirmed addresses would be a queue
 * nobody could work down.
 */
export const awaitsApproval = (f: FreeYearFacts): boolean => freeYearStage(f) === "awaiting_approval";

/**
 * The two waits, in the order they happen — the People facet's options.
 *
 * 🛑 THEY ARE BOTH OFFERED, AND NOT ONLY BECAUSE A ONE-OPTION FACET DOES NOT
 * RENDER (`FacetGroup` hides a group with a single live option, on the house
 * rule that filtering to the only answer filters nothing). They are two
 * different queues: "waiting for the applicant" is somebody the office may want
 * to chase, "waiting for the office" is somebody the office is holding up, and
 * they look identical on a membership row because both are `pending`.
 *
 * 🛑 THE STAGE KEY IS THE STORED TOKEN, never the label. A saved view keeps what
 * the tick-box wrote, so a copy-edit to "Awaiting approval" would silently empty
 * every view saved under the old wording — the failure `LEGACY_TIER_CODE_SLUG`
 * in lib/people-filter.ts exists to repair.
 */
export const FREE_YEAR_WAITS: FreeYearStage[] = ["awaiting_verification", "awaiting_approval"];
