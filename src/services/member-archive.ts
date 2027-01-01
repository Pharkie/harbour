import { and, eq, exists, gt, inArray, isNull, notExists, or, sql } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { contributions, erasureRequests, eventRecordings, eventRecordingTickets, events, memberRoles, members, membershipPeriods, memberships } from "../db/schema/index.js";
import { assertSection, type Actor } from "./authz.js";
import { recordAudit, recordAuditIn } from "./audit.js";
import { liveMembership } from "./membership-check.js";
import { assertMayEndStaffLogin } from "./staff-logins.js";
import { nameOf } from "../lib/member-name.js";
import { LAPSE_ARCHIVE_REASON } from "../lib/lapse-archive.js";
import { canSeeRecording, RECORDING_VISIBILITIES } from "../lib/recordings.js";

// Archiving and reinstating a member record (design Rev B §29).
//
// ARCHIVED IS A FILING STATE, NOT AN ERASURE, and the distinction is a
// compliance one rather than a wording preference: an archived record still
// holds the person's name, address and history, so it does not answer an
// erasure request. Never describe it as erased, deleted or removed.
//
// What archiving does: out of the public directory, out of every mailing,
// sign-in disabled, any staff role removed, out of the headline figures. What
// it does not do: touch the record, which stays complete, findable, readable
// and exportable by staff.

/**
 * 🛑 THE CONSENT RULE, and it is the whole reason this file exists.
 *
 * REINSTATE BRINGS THE RECORD BACK AND NOTHING ELSE. It must not restore the
 * public directory listing, and it must not restore any email subscription.
 * Both of those were CONSENT, and consent does not resume because a filing
 * state changed. Somebody archived in 2024 and reinstated in 2027 has not
 * agreed to anything in the meantime.
 *
 * The tempting implementation snapshots `directoryOptIn` and `marketingOptIn`
 * on archive and puts them back on reinstate. That is why NOTHING IS
 * SNAPSHOTTED HERE: with no stored "previous value" to restore, the wrong
 * behaviour is not one edit away; it would have to be deliberately added.
 *
 * Held by `tests/integration/member-archive.integration.test.ts`.
 */
export type ArchiveResult = { ok: true } | { ok: false; reason: "not_found" | "still_a_member" };

/**
 * Can this person sign in?
 *
 * DERIVED from the filing state rather than stored as its own flag. That is
 * deliberate: sign-in is ACCESS, not consent, so it should come back when the
 * record does — and deriving it means reinstate restores access without
 * "restoring" anything, which keeps the consent rule structurally true instead
 * of something a future edit has to remember.
 */
export const canSignIn = (m: { filingState: string }): boolean => m.filingState !== "archived";

/**
 * A contact takes a membership: file them `member`, in the transaction that
 * writes their first membership row. `contact` means no membership, ever
 * (`memberFilingState`), and the auto-archive job reads `member` only, so a
 * contact left filed as one would never be filed away once they lapse.
 * `member` and `archived` are left as they are.
 */
export async function fileAsMember(exec: DbOrTx, memberId: string): Promise<void> {
  await exec
    .update(members)
    .set({ filingState: "member" })
    .where(and(eq(members.id, memberId), eq(members.filingState, "contact")));
}

/**
 * The other way: somebody whose only membership row was an unfinished join is
 * filed back as a `contact` once that row is removed (`expireStalePendingJoins`
 * in services/membership.ts). A `pending` row was never a membership, so a
 * person left with no membership row and no membership period has never held
 * one. Anybody with either stays `member`; `archived` is left as it is.
 */
export async function fileBackAsContact(exec: DbOrTx, memberIds: readonly string[]): Promise<void> {
  if (memberIds.length === 0) return;
  await exec
    .update(members)
    .set({ filingState: "contact" })
    .where(
      and(
        inArray(members.id, [...memberIds]),
        eq(members.filingState, "member"),
        notExists(exec.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, members.id))),
        notExists(exec.select({ id: membershipPeriods.id }).from(membershipPeriods).where(eq(membershipPeriods.memberId, members.id))),
      ),
    );
}

/**
 * Archive without an actor, for the monthly job, which nobody triggers.
 *
 * The authorization check lives on `archiveMember` below, at the interactive
 * edge, as for every cron-invoked service (see `expireAbandonedJoins`). The job
 * must not grow its own copy of the write: `applyArchive` turns the directory
 * and mailing flags OFF and does not remember what they were, and a second
 * implementation is how that rule comes to be half-applied.
 */
export async function archiveMemberSystem(memberId: string, opts: { reason: string }): Promise<ArchiveResult> {
  return applyArchive(memberId, { reason: opts.reason, by: null }, null);
}

/**
 * File a record away. `reason` is the office's words ("Lapsed 24 months", or
 * whatever they typed); `by` is null when the automatic job did it, which is
 * how the record says whether a human was involved.
 */
export async function archiveMember(
  actor: Actor,
  memberId: string,
  opts: { reason: string; by?: string | null } = { reason: "Archived by staff" },
): Promise<ArchiveResult> {
  assertSection(actor, "people", "write");
  await assertMayEndStaffLogin(actor, memberId, "archive");
  return applyArchive(memberId, opts, actor);
}

/** The write itself. One copy, shared by the staff path and the job. */
async function applyArchive(memberId: string, opts: { reason: string; by?: string | null }, actor: Actor): Promise<ArchiveResult> {
  const [existing] = await db.select({ id: members.id, filingState: members.filingState }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!existing) return { ok: false, reason: "not_found" };
  if (existing.filingState === "archived") return { ok: true }; // idempotent

  // YOU CANNOT FILE AWAY SOMEBODY WHO IS STILL A MEMBER.
  //
  // Archiving means the membership is over: out of the directory, out of every
  // mailing, sign-in disabled. Doing that to a live membership produces a
  // record reading "Active · Archived", which nobody can explain, and it
  // silently revokes access somebody has paid for. The auto-archive job only
  // considers lapsed and cancelled memberships, and the retention policy
  // archives after 24 months lapsed; this guard holds the rule for the staff
  // button too.
  //
  // To file away a member leaving mid-term, end the membership first (cancel
  // it), then archive: the membership ended on the day it ended.
  //
  // "Live" is not `status = 'active'`. Turning off auto-renewal writes
  // `cancelled` IMMEDIATELY with `cancel_at` = the end of the period paid for,
  // so a member who cancels in month two of twelve is still a member for ten
  // more months. Archiving them would disable the sign-in they have paid for.
  // 🛑 So this asks the shared `liveMembership(now)` from
  // services/membership-check.ts, never its own copy: two files disagreeing
  // about one idea is the drift the chokepoint test exists to stop.
  //
  // `pending` is added HERE and only here, because this is a wider question
  // than "is this person a member?": a join in flight is not a membership, but
  // filing the record away underneath it would strand the checkout.
  const now = new Date();
  const live = await db
    .select({ id: memberships.id })
    .from(memberships)
    .where(and(eq(memberships.memberId, memberId), or(eq(memberships.status, "pending"), liveMembership(now))))
    .limit(1);
  if (live[0]) return { ok: false, reason: "still_a_member" };

  // 🛑 AND ANY STAFF ROLE GOES WITH IT, in the same write. Sign-in comes back
  // with the filing state (`canSignIn`), and both ways back are open to people
  // who may not grant access: Reinstate is People-write, and a rejoin needs only
  // a payment. So an archived record holds no role to bring back, and staff
  // access after it is a fresh grant by a superadmin. (Archiving a staff record
  // is superadmin-only, `assertMayEndStaffLogin`; the monthly job skips staff.)
  const droppedRoles = await db.transaction(async (tx) => {
    await tx
      .update(members)
      .set({
        filingState: "archived",
        archivedAt: new Date(),
        archivedBy: opts.by === undefined ? (actor?.id ?? null) : opts.by,
        archivedReason: opts.reason,
        // Out of the directory and out of every mailing, as of now. These are the
        // consent flags, and archiving TURNS THEM OFF — it does not remember what
        // they were.
        directoryOptIn: false,
        marketingOptIn: false,
      })
      .where(eq(members.id, memberId));
    // Archiving takes every staff role, so AI access and API keys go too.
    await (await import("./api-keys.js")).withdrawAiAccess(tx, memberId);
    return tx.delete(memberRoles).where(eq(memberRoles.memberId, memberId)).returning({ role: memberRoles.role });
  });

  await recordAudit({ actor, action: "member.archived", subjectId: memberId, detail: { reason: opts.reason } });
  // The opt-out above is SQL only: tell Mailchimp now (best-effort, never throws).
  // Staff archiving one person only. The scheduled job (no actor) leaves its
  // records to the nightly sweep, which limits how many it takes at once.
  if (actor) await (await import("./mailchimp-sync.js")).syncMailchimpMember(memberId);
  if (droppedRoles.length > 0) {
    await recordAudit({ actor, action: "member.role_changed", subjectId: memberId, detail: { from: droppedRoles.map((r) => r.role), to: "member" } });
  }

  // 🛑 AND THE STRIPE MANDATE ENDS HERE. A mandate left live on an archived
  // record would start billing again once the person rejoins, so it is ended
  // at the source rather than refused later in the webhook.
  //
  // Safe HERE only because of the guard above: this function refuses to archive
  // anybody with a live membership, including the cancel-at-period-end case
  // where somebody is `cancelled` and still a member for months. So by the time
  // we reach this line, any subscription still live is one nothing is entitled
  // to charge for.
  //
  // 🛑 AFTER the archive write and its audit line, never before. The unattended
  // 24-month job shares this write with the staff button, and a job must not
  // leave a record un-archived because Stripe had a bad night. A refusal files
  // an entry naming the subscription instead. It never throws.
  const { cancelMandatesForArchivedMember } = await import("./stripe.js");
  await cancelMandatesForArchivedMember(memberId);
  return { ok: true };
}

/**
 * Bring a record back — and nothing else. See the consent rule above.
 */
export async function reinstateMember(actor: Actor, memberId: string): Promise<ArchiveResult> {
  assertSection(actor, "people", "write");
  return applyReinstate(memberId, actor, "member.reinstated", {});
}

/**
 * Reinstate because the person REJOINED and paid — no staff actor, because
 * nobody in the office did this.
 *
 * 🛑 Called from the `activate_membership` settlement, only for a Checkout
 * Session the join flow marked as a rejoin (services/stripe.ts), and by the
 * one-off membership import, for a record archived as lapsed whose membership
 * was renewed where it is coming from. It is NOT a general "un-archive on payment" — the
 * webhook guard that refuses a late payment on a stale mandate is untouched and
 * must stay that way. See the boundary note at `refuseIfArchived`.
 *
 * It shares `applyReinstate` with the staff path deliberately, for the reason
 * `archiveMemberSystem` shares `applyArchive`: the consent rule lives in the
 * write, and a second copy of the write is how a rule comes to be half-applied.
 * The only difference between the two callers is the verb in the audit trail.
 */
export async function reinstateMemberForRejoin(memberId: string, detail: Record<string, unknown> = {}, tx?: DbOrTx): Promise<ArchiveResult> {
  return applyReinstate(memberId, null, "member.rejoined", detail, tx);
}

/** The recordings a buyer can watch: `canSeeRecording` for somebody who bought
 *  or booked, and is neither staff nor a current member. */
const BUYERS_WATCH = RECORDING_VISIBILITIES.filter((v) => canSeeRecording(v, { staff: false, member: false }, true));

/**
 * What an archived record can be brought back by: something bought to read or
 * watch signed in. A journal article or issue, or a paid event recording that
 * can still be watched (the event published, a recording on it open to its
 * buyers: services/event-recordings.ts). Never a booked place, which needs no
 * account to attend.
 */
export const restorablePurchase = () =>
  or(
    inArray(contributions.type, ["article_purchase", "issue_purchase"]),
    and(
      eq(contributions.type, "event_ticket"),
      sql`${contributions.metadata}->>'recording' = 'true'`,
      gt(contributions.amountPennies, 0),
      exists(
        db
          .select({ id: eventRecordingTickets.id })
          .from(eventRecordingTickets)
          .innerJoin(events, eq(events.id, eventRecordingTickets.eventId))
          .innerJoin(eventRecordings, eq(eventRecordings.eventId, events.id))
          .where(and(eq(eventRecordingTickets.contributionId, contributions.id), eq(eventRecordingTickets.memberId, contributions.memberId), eq(events.published, true), inArray(eventRecordings.visibility, BUYERS_WATCH))),
      ),
    ),
  )!;

/**
 * May THIS purchase (`restorablePurchase`) bring this record back (`reinstateMemberForPurchase`)?
 *
 * `restore`: the monthly job filed it for a long lapse, and nothing else says
 * otherwise. `office`: archived, but somebody filed it (by hand, which includes
 * logging an erasure request and archiving a staff record), a request is open,
 * or the record holds a role: the office is told and decides. `none`: not
 * archived, erased or merged, or the purchase is not this person's paid one (a
 * refunded purchase is not) or is a recording that can no longer be watched.
 */
export async function purchaseRestoreVerdict(memberId: string, contributionId: string): Promise<"restore" | "office" | "none"> {
  const [m] = await db
    .select({ filingState: members.filingState, by: members.archivedBy, reason: members.archivedReason })
    .from(members)
    .where(and(eq(members.id, memberId), isNull(members.deletedAt)))
    .limit(1);
  if (!m || m.filingState !== "archived") return "none";
  const [bought] = await db
    .select({ id: contributions.id })
    .from(contributions)
    .where(and(eq(contributions.id, contributionId), eq(contributions.memberId, memberId), eq(contributions.status, "succeeded"), restorablePurchase()))
    .limit(1);
  if (!bought) return "none";
  const [role] = await db.select({ id: memberRoles.memberId }).from(memberRoles).where(eq(memberRoles.memberId, memberId)).limit(1);
  const [erasure] = await db.select({ id: erasureRequests.id }).from(erasureRequests).where(and(eq(erasureRequests.memberId, memberId), isNull(erasureRequests.dischargedAt))).limit(1);
  return !m.by && LAPSE_ARCHIVE_REASON.test(m.reason ?? "") && !role && !erasure ? "restore" : "office";
}

/** Reinstate because the person bought something and then used the link
 *  emailed to the address on the record (services/password-reset.ts). The one
 *  caller has already asked `purchaseRestoreVerdict`. */
export async function reinstateMemberForPurchase(memberId: string): Promise<ArchiveResult> {
  return applyReinstate(memberId, null, "member.reinstated", { via: "purchase-link" });
}

/** The write itself. One copy, shared by the staff path, the rejoin and the purchase. */
async function applyReinstate(
  memberId: string,
  actor: Actor,
  action: "member.reinstated" | "member.rejoined",
  detail: Record<string, unknown>,
  tx?: DbOrTx,
): Promise<ArchiveResult> {
  const exec = tx ?? db;
  const [existing] = await exec.select({ id: members.id, filingState: members.filingState, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!existing) return { ok: false, reason: "not_found" };
  // `contact` when they hold no membership row, so an archived contact (a
  // booking contact whose erasure request was logged, say) comes back a
  // contact, not a member. A rejoiner has no row yet either: the settlement
  // that reinstates them writes one and files them `member` (`fileAsMember`).
  const [held] = await exec.select({ id: memberships.id }).from(memberships).where(eq(memberships.memberId, memberId)).limit(1);

  await exec
    .update(members)
    .set({
      filingState: held ? "member" : "contact",
      archivedAt: null,
      archivedBy: null,
      archivedReason: null,
      // NOTHING ELSE. `directoryOptIn` and `marketingOptIn` are deliberately
      // absent from this SET — they stay exactly as they are, which is off. If
      // the member wants to be listed again, or to receive mail again, they say
      // so and that is a fresh consent with its own date.
    })
    .where(eq(members.id, memberId));

  const entry = {
    actor,
    action,
    subjectId: memberId,
    // `audit_log.subject_id` is `on delete set null`, so without the name an
    // erasure later would leave an entry saying somebody rejoined and not who.
    // It matters more for the rejoin, which has no actor to fall back on.
    subjectLabel: nameOf(existing),
    detail,
  };
  // Inside a caller's transaction the entry lands with the change or neither does.
  if (tx) await recordAuditIn(tx, entry);
  else await recordAudit(entry);
  return { ok: true };
}
