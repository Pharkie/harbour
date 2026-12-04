import { eq, type SQL } from "drizzle-orm";

import { db } from "../db/client.js";
import { membershipTiers, memberships } from "../db/schema/index.js";
import { MEMBERSHIP_WELCOME_LISTING_LINE } from "../lib/system-email-templates.js";
import { currentMembershipFirst } from "./membership-check.js";

/**
 * MAY A MEMBER ON THIS TIER BE IN FIND A THERAPIST AT ALL? The one place that
 * answers it, in the two forms the question gets asked in. Students may not list
 * themselves until qualified, so their tier has it off.
 *
 * The fact is `membership_tiers.directory_listing_included`. It is a COLUMN
 * rather than the slug `student` for the reason `asks_still_training` is: a
 * second training-shaped tier, or a rate "with" or "without directory listing",
 * is a row the office adds, and nothing in the code should have to hear about
 * it.
 *
 * ── The two forms, and why there are two ──────────────────────────────────
 *
 * They are the same fact asked of different subjects, and both live here so a
 * screen cannot answer one of them differently from the other (compare
 * `liveMembership` in services/membership-check.ts).
 *
 *  1. `tierIncludesDirectoryListing()` — SQL, for the whole population at once.
 *     `listedInDirectory` in services/directory.ts composes it with
 *     `liveMembership(now)` inside its `exists(...)`, so the public directory
 *     asks "is there a live membership here whose tier carries a listing?" in
 *     one statement. It stays a fragment rather than a ready-made
 *     tier-and-membership pair so that directory.ts goes on calling the shared
 *     membership predicate itself — which is what
 *     tests/unit/membership-check-chokepoint.test.ts checks, and what stops the
 *     paid-through rule being re-hidden behind a second wrapper.
 *
 *  2. `mayListInDirectory(memberId)` — one person, and about the CONTROL rather
 *     than the listing: whether to offer them the switch at all. It deliberately
 *     does NOT require a live membership, because a lapsed member keeps their
 *     listing decision ("kept, and returns when your membership does") and has
 *     to keep the switch that holds it. What it asks is the tier they are on.
 *
 * ── What it does NOT do ───────────────────────────────────────────────────
 *
 * 🛑 NOTHING HERE WRITES A MEMBER ROW, and that is the design rather than an
 * omission. Turning a tier's flag off, or moving somebody onto a tier that has
 * it off, takes their entry off the public directory the instant it happens —
 * because this is read live — while `members.directory_opt_in` stays exactly as
 * the member left it. So the act is reversible: switch the tier back on, or
 * move them back, and every listing returns as it was. Clearing the opt-in
 * would destroy a member's own answer on the Society's behalf, and it is also
 * what makes "moving somebody onto an included tier does not auto-list them"
 * true: their own opt-in decides, which is the whole of the rule.
 *
 * Archiving a member is the one thing that DOES clear the opt-in, and stays
 * that way: that is a consent rule (§29), not a tier rule.
 */

/**
 * The column, read in exactly one place — form 1 above. Requires
 * `membership_tiers` to be in the query already; `listedInDirectory` joins it
 * to `memberships` inside its `exists(...)`.
 */
export const tierIncludesDirectoryListing = (): SQL | undefined => eq(membershipTiers.directoryListingIncluded, true);

/**
 * May this member choose to be in Find a therapist — form 2 above.
 *
 * The tier of their CURRENT membership (`currentMembershipFirst`): the row
 * `getAccountSummary` reads for the membership card and the admin record shows,
 * so the account page, the record's save and the wizard cannot describe
 * different memberships. A member with no membership row at all is allowed:
 * nothing excludes them, and they are not listed anyway for want of the live
 * membership the public predicate requires.
 */
export async function mayListInDirectory(memberId: string): Promise<boolean> {
  const [row] = await db
    .select({ included: membershipTiers.directoryListingIncluded })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(eq(memberships.memberId, memberId))
    .orderBy(currentMembershipFirst())
    .limit(1);
  return row?.included ?? true;
}

/**
 * The welcome email's Find a therapist bullet, for this member's tier, so a
 * member on a tier without a listing is not promised one on the day they join.
 *
 * Asked of `mayListInDirectory`, the question the account page and the
 * onboarding wizard already ask, rather than of the tier row again here: three
 * screens and an email, one answer about one member.
 *
 * Its own function rather than a ternary at each call site, because the welcome
 * email has TWO senders — a first payment (services/stripe.ts) and a free-year
 * approval (services/free-year.ts) — and they must agree by construction.
 */
export async function welcomeListingLine(memberId: string): Promise<string> {
  return (await mayListInDirectory(memberId)) ? MEMBERSHIP_WELCOME_LISTING_LINE : "";
}
