import { and, eq, gt, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";

import { db } from "../db/client.js";
import { members, memberships, membershipTiers } from "../db/schema/index.js";
import type { Actor } from "./authz.js";

/**
 * Is this membership row live right now? The SQL half of the definition, on its
 * own so nothing has to hand-copy it.
 *
 * 🛑 Paid-through counts. Turning off auto-renewal does not end a membership:
 * Stripe writes `cancelled` at once and records `cancel_at` as the end of the
 * period already paid for, and the member keeps the journal, archive,
 * recordings, members' ticket rate and listing until that date.
 *
 * `coalesce(cancel_at, current_period_end) > now`: `current_period_end` is the
 * fallback for a row with no `cancel_at` (a manual cancellation, an old import).
 * Both null is not live: a missing column must not hand out content.
 *
 * 🛑 A function because `now` must come from the caller, not `now()` in the SQL:
 * the reconciler (services/membership-history.ts) asks "as of" an instant it is
 * given, and the tests pin it.
 *
 * Not `pending`: a join whose first payment has not landed is not a membership.
 * `services/member-archive.ts` adds `pending` for its own, wider question.
 */
export function liveMembership(now: Date): SQL | undefined {
  return or(
    eq(memberships.status, "active"),
    and(
      eq(memberships.status, "cancelled"),
      // coalesce(cancel_at, current_period_end) > now, spelled out in drizzle so
      // the column types stay checked. `gt` on a NULL column is NULL, never
      // true, so "both dates null" falls out as not-live without a third clause.
      or(gt(memberships.cancelAt, now), and(isNull(memberships.cancelAt), gt(memberships.currentPeriodEnd, now))),
    ),
  );
}

/**
 * Which of a member's membership rows speaks for them, as an ORDER BY: the
 * first row under it is "their membership" on every screen and in every write.
 * The admin record, its edits and Change tier, the member's account, the card
 * and renewal flows, the onboarding wizard and the People list all take it, so
 * no two of them can describe different memberships.
 *
 * 🛑 Anyone can hold several rows: a lapsed member who pressed Rejoin (the join
 * writes a new `pending` row beside the old one), a rejoiner, two records
 * merged. Without one order each reader picks its own row, and Change tier can
 * move a membership the record is not showing.
 *
 * The order is "the row that is true now, then the most recent":
 *  - `liveMembership(now)` first, so the record agrees with every gate about
 *    which membership is running (a paid-through cancellation counts).
 *  - then `started_at` descending, nulls last: a self-serve `pending` join has
 *    no `started_at`, and an unpaid row must not outrank a real one. A lapsed
 *    member with an unfinished rejoin is a former member until it is paid.
 *  - then `created_at`, so two rows stamped in the same second still resolve.
 *
 * `coalesce(…, false)` because the predicate is three-valued: a `cancelled` row
 * with both dates null is NULL, and Postgres sorts NULLS FIRST under `desc`.
 *
 * `.orderBy(currentMembershipFirst(now))` with `.limit(1)` for one member;
 * `selectDistinctOn([memberships.memberId])` with the member id ahead of it for
 * many. Not for a payment settling a join: that is the row the join wrote (see
 * `activate_membership` in services/stripe.ts).
 */
export function currentMembershipFirst(now: Date = new Date()): SQL {
  const live = sql<boolean>`(${liveMembership(now)})`;
  return sql`coalesce(${live}, false) desc, ${memberships.startedAt} desc nulls last, ${memberships.createdAt} desc`;
}

/** The id of the row `currentMembershipFirst` puts first, or null for somebody
 *  who has never had a membership. */
export async function currentMembershipId(memberId: string, now: Date = new Date()): Promise<string | null> {
  const [row] = await db
    .select({ id: memberships.id })
    .from(memberships)
    .where(eq(memberships.memberId, memberId))
    .orderBy(currentMembershipFirst(now))
    .limit(1);
  return row?.id ?? null;
}

/**
 * Is this person a member? The one place that answers it.
 *
 * Member means a current, active, paying member. Not a login, not a former
 * member, not lapsed, archived or erased.
 *
 * `tests/unit/membership-check-chokepoint.test.ts` keeps this the only copy of
 * the query: a gate that writes its own copy is a red test.
 *
 * 🛑 No role bypass here. Staff are not members, and price follows membership,
 * not role. Reading gated content by role is a separate entitlement, so the read
 * gates apply their own `roleCan(...)` BEFORE calling this; keeping the two
 * apart lets a price check and a read check share one definition of "member".
 *
 * What the query asks, and why each clause is there:
 *  - `liveMembership(now)`: active, or cancelled and paid through to a date
 *    still ahead. `pending` has not started and `lapsed` is over.
 *  - `filing_state <> 'archived'`: archived does not count. The archive path
 *    refuses anyone with a live membership, but the Stripe webhook can
 *    reactivate an archived record on a late payment, so it is checked here.
 *  - `deleted_at is null`: an erasure hard-deletes the row, and `deleted_at` is
 *    set only on the losing side of a merge (services/member-merge.ts). Cheap,
 *    and it keeps this function correct on its own terms.
 */
export async function hasCurrentMembership(memberId: string, now: Date = new Date()): Promise<boolean> {
  const [row] = await db
    .select({ id: memberships.id })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    .where(and(eq(memberships.memberId, memberId), liveMembership(now), ne(members.filingState, "archived"), isNull(members.deletedAt)))
    .limit(1);
  return Boolean(row);
}

/**
 * The same question for many people at once: which of these ids is a member
 * today. Same three clauses, one round trip, so a list screen (the event
 * attendee list) never hand-rolls an `exists(a membership row)` that counts a
 * lapsed member as a member.
 *
 * The same predicate as `hasCurrentMembership` with `=` moved to `in`: a new
 * clause goes in both.
 */
export async function currentMemberIds(memberIds: string[], now: Date = new Date()): Promise<Set<string>> {
  const ids = [...new Set(memberIds)];
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ memberId: memberships.memberId })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    .where(and(inArray(memberships.memberId, ids), liveMembership(now), ne(members.filingState, "archived"), isNull(members.deletedAt)));
  return new Set(rows.map((r) => r.memberId));
}

/**
 * Is this person a STUDENT member: a current membership, by the same three
 * clauses as `hasCurrentMembership`, on a training tier
 * (`membership_tiers.asks_still_training`)? What a student members' ticket
 * asks (lib/ticket-audience.ts).
 *
 * 🛑 A FACT ABOUT THE TIER, NOT ITS SLUG, for the reason the column gives: a
 * second training-shaped tier is a student tier too. And the LIVE row's tier:
 * a lapsed student who holds a current membership on another tier is a
 * member, not a student member.
 */
export async function hasCurrentStudentMembership(memberId: string, now: Date = new Date()): Promise<boolean> {
  const [row] = await db
    .select({ id: memberships.id })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(and(eq(memberships.memberId, memberId), liveMembership(now), ne(members.filingState, "archived"), isNull(members.deletedAt), eq(membershipTiers.asksStillTraining, true)))
    .limit(1);
  return Boolean(row);
}

/** The same question for a request's actor. */
export async function isCurrentStudentMember(actor: Actor): Promise<boolean> {
  if (!actor?.id) return false;
  return hasCurrentStudentMembership(actor.id);
}

/**
 * The same question for a request's actor. Signed out is not a member, and
 * neither is "signed in" on its own.
 */
export async function isCurrentMember(actor: Actor): Promise<boolean> {
  if (!actor?.id) return false;
  return hasCurrentMembership(actor.id);
}

/**
 * Is this record exactly what an unfinished join leaves behind, and nothing
 * more? `createJoiner` (services/membership.ts) writes one `pending` / `auto`
 * membership and the payment starts it, so an untouched one means the Society has
 * had nothing from this address and loses nothing by sending it back to
 * Checkout.
 *
 * Two callers: `startJoin` lets a signed-out retry of the same address resume
 * rather than be refused as `email_taken`, and the account summary offers the
 * payment on the Membership card instead of "Manage membership".
 *
 * 🛑 It must be their ONLY membership row. A lapsed member who presses renew and
 * closes the tab holds their old row and a fresh `pending` one, as does anyone
 * the office set up and invoiced. Asking only "is there an unpaid pending row?"
 * would let a stranger typing their address resume their record.
 *
 * `startedAt` and `stripeSubscriptionId` are both checked because either alone
 * can be the trace of a payment: the webhook stamps them together
 * (services/stripe.ts, `activate_membership`), but a hand-edited row can carry
 * one without the other.
 */
export async function isAbandonedJoin(memberId: string): Promise<boolean> {
  const rows = await db
    .select({
      status: memberships.status,
      renewalType: memberships.renewalType,
      startedAt: memberships.startedAt,
      subscriptionId: memberships.stripeSubscriptionId,
    })
    .from(memberships)
    .where(eq(memberships.memberId, memberId));
  const only = rows[0];
  return rows.length === 1 && only!.status === "pending" && only!.renewalType === "auto" && only!.startedAt == null && only!.subscriptionId == null;
}
