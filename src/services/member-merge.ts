import { and, eq, exists, inArray, isNull, sql } from "drizzle-orm";

import { db, type DbOrTx } from "../db/client.js";
import { members, memberships, membershipTiers } from "../db/schema/index.js";
import { SOURCE_UNDATED_UNSUBSCRIBE, SOURCE_UNPROVEN_JOIN } from "../lib/email-prefs.js";
import { deriveStatus } from "../lib/member-status.js";
import { assertCan, assertSection, ServiceError, type Actor } from "./authz.js";
import { MEMBER_LINKS, splitRef } from "./member-links.js";
import { firstJoinedByMember } from "./membership-history.js";
import { currentMembershipFirst, liveMembership } from "./membership-check.js";
import { assertMayChangeStaffLogin, assertMayEndStaffLogin } from "./staff-logins.js";
import { heldRoles, rolesFrom } from "./staff-roles.js";

// Duplicate-member detection + merge.
// Detection: members linked by a shared email OR a shared normalised name.
// Merge: re-point every reference to the survivor in one transaction, dedupe the
// unique-keyed tables, drop the merged record's singular rows (auth, sessions),
// then soft-delete it. The membership goes with the person: see `mergeMembers`.
// people:write (merge); the whole list and Record history (detect).

// ── Detection ────────────────────────────────────────────────────────────────

// Shapes shared with the admin island's Duplicates screen — canonical copy in
// lib/member-admin.ts (see the shared-vocabulary rule in CLAUDE.md).
import type { DuplicateGroup, DuplicateMember } from "../lib/member-admin.js";
import { suggestKeep } from "../lib/duplicate-keep.js";
import { nameOf } from "../lib/member-name.js";

export type { DuplicateGroup, DuplicateMember };

const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

type DuplicateKey = { id: string; email: string; first: string; last: string };
const emailKey = (r: DuplicateKey) => norm(r.email);
const nameKey = (r: DuplicateKey) => (r.first.trim() && r.last.trim() ? `${norm(r.first)} ${norm(r.last)}` : "");

function groupedDuplicates<T extends DuplicateKey>(rows: T[]) {
  // Union-find over members; link any two that share an email or a name key.
  const parent = new Map<string, string>(rows.map((r) => [r.id, r.id]));
  const find = (x: string): string => {
    let p = parent.get(x)!;
    while (p !== parent.get(p)!) p = parent.get(p)!;
    parent.set(x, p);
    return p;
  };
  const union = (a: string, b: string) => parent.set(find(a), find(b));
  const link = (key: (r: (typeof rows)[number]) => string) => {
    const seen = new Map<string, string>();
    for (const r of rows) {
      const k = key(r);
      if (!k) continue;
      const first = seen.get(k);
      if (first) union(first, r.id);
      else seen.set(k, r.id);
    }
  };
  link(emailKey);
  link(nameKey);

  const byRoot = new Map<string, (typeof rows)[number][]>();
  for (const r of rows) {
    const root = find(r.id);
    (byRoot.get(root) ?? byRoot.set(root, []).get(root)!).push(r);
  }

  return [...byRoot.values()].filter((g) => g.length >= 2);
}

// The bell needs only the group count. Skip record details, membership
// history and survivor suggestions until the existing screen is opened.
export async function countDuplicateGroups(actor: Actor, tx: DbOrTx = db): Promise<number> {
  assertCan(actor, "people.list", "read");
  assertCan(actor, "person.records", "read");
  const rows = await tx.select({ id: members.id, first: members.firstName, last: members.lastName, email: members.email })
    .from(members).where(isNull(members.deletedAt));
  return groupedDuplicates(rows).length;
}

/** Groups of likely-duplicate members — linked (transitively) by a shared email
 *  or a shared first+last name. Each returned group has 2+ members. */
export async function findDuplicateGroups(actor: Actor): Promise<DuplicateGroup[]> {
  // Merging duplicates is Record history and data requests (row 13), and
  // finding them is a sweep of the whole list: both, whole. Each group shows
  // town, joined and accreditation, which every role holding both reads.
  assertCan(actor, "people.list", "read");
  assertCan(actor, "person.records", "read");
  const rows = await db
    .select({ id: members.id, fullName: members.fullName, first: members.firstName, last: members.lastName, email: members.email, createdAt: members.createdAt, updatedAt: members.updatedAt, accreditation: members.accreditation, town: members.town, filingState: members.filingState })
    .from(members)
    .where(isNull(members.deletedAt));

  const grouped = groupedDuplicates(rows);
  const groupedIds = grouped.flatMap((g) => g.map((r) => r.id));
  const membership = await membershipLabels(groupedIds);
  const firstJoined = await firstJoinedByMember(groupedIds);
  const speaking = await db
    .selectDistinctOn([memberships.memberId], { memberId: memberships.memberId, current: sql<boolean>`coalesce(${liveMembership(new Date())}, false)`, startedAt: memberships.startedAt })
    .from(memberships)
    .where(and(inArray(memberships.memberId, groupedIds), inArray(memberships.status, ["active", "lapsed", "cancelled"])))
    .orderBy(memberships.memberId, currentMembershipFirst());
  const speaks = new Map(speaking.map((r) => [r.memberId, r]));

  const groups: DuplicateGroup[] = [];
  for (const g of grouped) {
    const dup = (key: (r: (typeof rows)[number]) => string) => {
      const seen = new Set<string>();
      return g.some((r) => {
        const k = key(r);
        if (!k) return false;
        if (seen.has(k)) return true;
        seen.add(k);
        return false;
      });
    };
    const byEmail = dup(emailKey);
    const byName = dup(nameKey);
    groups.push({
      suggestedKeepId: suggestKeep(g.map((r) => ({ id: r.id, archived: r.filingState === "archived", current: speaks.get(r.id)?.current ?? false, lastStart: speaks.get(r.id)?.startedAt?.getTime() ?? null }))),
      reason: byEmail && byName ? "both" : byEmail ? "email" : "name",
      members: g
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .map((r) => ({ id: r.id, name: nameOf({ fullName: r.fullName, firstName: r.first, lastName: r.last }), first: r.first, last: r.last, email: r.email, joined: firstJoined.get(r.id)?.toISOString() ?? "", updatedAt: r.updatedAt.toISOString(), archived: r.filingState === "archived", accreditation: r.accreditation ?? "", town: r.town ?? "", membership: membership.get(r.id) ?? "No membership" })),
    });
  }
  // Most-recently-relevant first: biggest groups, then by earliest join.
  return groups.sort((a, b) => b.members.length - a.members.length);
}

/** Each record's membership in a few words, from the row that speaks for it
 *  (`currentMembershipFirst`), so the office can see which of two records
 *  holds the one being paid for. */
export async function membershipLabels(ids: string[], now: Date = new Date()): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .selectDistinctOn([memberships.memberId], {
      memberId: memberships.memberId,
      status: memberships.status,
      cancelAt: memberships.cancelAt,
      currentPeriodEnd: memberships.currentPeriodEnd,
      autoRenews: sql<boolean>`${memberships.renewalType} = 'auto' and ${memberships.stripeSubscriptionId} is not null and ${memberships.cancelAt} is null`,
      tier: membershipTiers.name,
    })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(inArray(memberships.memberId, ids))
    .orderBy(memberships.memberId, currentMembershipFirst(now));
  return new Map(
    rows.map((r) => {
      const status = deriveStatus(r.status, r, now);
      return [r.memberId, status === "Active" ? (r.autoRenews ? `${r.tier} · auto-renewing` : r.tier) : status];
    }),
  );
}

// ── Merge ────────────────────────────────────────────────────────────────────

// Profile columns the UI may copy from the merged record onto the survivor.
// NOT email/slug: those are globally unique (the merged row still holds them
// during the merge), so the survivor keeps its own.
// Private contact fields only: what goes live on Find a therapist (bio,
// website, trading name, languages, accreditation) is never filled silently.
// The home address is one unit (`HOME_ADDRESS`), never column by column.
const FILLABLE = ["phone", "work_email"];
const HOME_ADDRESS = ["address", "address_line2", "town", "postcode", "country"];
// A country alone is not an address: emptiness is judged on these four.
const HOME_LINES = ["address", "address_line2", "town", "postcode"];
const COPYABLE = new Set(["first_name", "last_name", "phone", "work_email", "address", "bio", "accreditation", "town", "trading_name", "website", "languages", "postcode"]);

// What the merge does with each column that references a person is decided in
// services/member-links.ts, beside what the record export and the erase do with
// it. The merged record is soft-deleted, so nothing cascades: a reference that
// is not moved stays on a record nobody can see.
const MOVED = Object.entries(MEMBER_LINKS).filter(([, l]) => l.merge === "move").map(([ref]) => splitRef(ref));
const DEDUPED = Object.entries(MEMBER_LINKS).flatMap(([ref, l]) => (Array.isArray(l.merge) ? [{ ref: splitRef(ref), key: l.merge as readonly string[] }] : []));
const DROPPED = Object.entries(MEMBER_LINKS).filter(([, l]) => l.merge === "drop").map(([ref]) => splitRef(ref)[0]);

// Columns holding a LIST of member ids, with no foreign key, so the schema walk
// in tests/unit/member-links.test.ts cannot see them. Rewritten in
// place by step 3b below, on unsent campaigns only: a sent campaign's list says
// whom it went to at the time, and its recipients carry their own member_id.
export const ID_LISTS: readonly string[] = ["email_campaigns.audience_member_ids"];

/** Merge `mergedId` into `survivorId`: optionally copy chosen profile fields,
 *  re-point all references, dedupe the unique-keyed tables, drop the merged
 *  record's singular rows, and soft-delete it. Idempotent-safe within a tx.
 *
 *  🛑 THE MEMBERSHIP GOES WITH THE PERSON. A paying member's record merged into
 *  a booking contact's keeps its membership, its Stripe subscription and its
 *  customer on the survivor, so the next renewal finds the row it renews. The
 *  merged record's membership rows move unless the survivor holds a current
 *  one; then the merged record's (none current) are dropped. Two current
 *  memberships are two people's worth of billing and the office ends one
 *  first. */
export async function mergeMembers(actor: Actor, survivorId: string, mergedId: string, copyColumns: string[] = []): Promise<void> {
  assertSection(actor, "people", "write");
  if (survivorId === mergedId) throw new ServiceError("invalid", "Choose two different records to merge.");

  const [survivor] = await db.select({ id: members.id, held: heldRoles, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, filingState: members.filingState }).from(members).where(sql`${members.id} = ${survivorId} and ${members.deletedAt} is null`).limit(1);
  const [merged] = await db.select({ id: members.id, held: heldRoles, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email }).from(members).where(sql`${members.id} = ${mergedId} and ${members.deletedAt} is null`).limit(1);
  if (!survivor || !merged) throw new ServiceError("not_found", "One of the records doesn’t exist (or is already merged).");
  const now = new Date();
  const holdsCurrent = async (id: string) => (await db.select({ id: memberships.id }).from(memberships).where(and(eq(memberships.memberId, id), liveMembership(now))).limit(1)).length > 0;
  // 🛑 OPEN MEMBERSHIP CHECKOUTS ARE CLOSED FIRST. A paid one is settled by
  // closing it, which can make a record current, so liveness is read after.
  // The merged record's goes in every merge (it must not be payable once the
  // record is gone); the survivor's too when the merged record is the current
  // one (it could not pay again for time already bought). Stripe unreachable
  // is a refusal: nothing is then known about what a page may still take.
  const { closeEarlierMembershipCheckout } = await import("./stripe.js");
  const stripeDown = () => new ServiceError("invalid", "Stripe could not be reached to close an open payment page. Try again shortly.");
  if ((await closeEarlierMembershipCheckout(mergedId)) === "unknown") throw stripeDown();
  const mergedLiveAtCheckoutClose = await holdsCurrent(mergedId);
  let mergedLive = mergedLiveAtCheckoutClose;
  if (mergedLive && (await closeEarlierMembershipCheckout(survivorId)) === "unknown") throw stripeDown();
  let survivorLive = await holdsCurrent(survivorId);
  if (survivorLive && mergedLive) throw new ServiceError("invalid", "Both records hold a current membership. Cancel one of them before merging.");
  // An archived record is no member whatever it holds (`hasCurrentMembership`).
  if (mergedLive && survivor.filingState === "archived") {
    throw new ServiceError("invalid", `${nameOf(survivor) || "The record to keep"} is archived and the other record holds a current membership. Reinstate the record before merging.`);
  }
  // A staff record on either side needs a superadmin; the merged one loses its
  // sign-in, so it may not be the last superadmin (services/staff-logins.ts).
  assertMayChangeStaffLogin(actor, rolesFrom(survivor.held).role, "merge");
  await assertMayEndStaffLogin(actor, mergedId, "merge");

  const cols = copyColumns.filter((c) => COPYABLE.has(c));
  // What the merge filled in from the other record, for the note and the audit.
  const filled: string[] = [];
  let homeCopied = false;

  const { queueMergeMandate, attemptMergeMandate } = await import("./merge-mandates.js");
  const { supersededMandateIds } = await import("./stripe-mandates.js");
  let mergedMandates: string[] = [];
  const mandateJobs: string[] = [];

  // The merged record's address is retired like a changed one (mailchimp-sync.ts).
  const { formerAddressAudience, rememberFormerAddress, archiveFormerAddresses } = await import("./mailchimp-sync.js");
  // Read inside the transaction, as the addresses then are.
  let formerAudience: string | null = null;
  let mergedEmail = merged.email;

  await db.transaction(async (tx) => {
    // Read the billing rows inside the merge, after locking them, so a
    // settlement that got there first changes what this merge may discard.
    await tx.select({ id: memberships.id }).from(memberships)
      .where(inArray(memberships.memberId, [survivorId, mergedId])).orderBy(memberships.id).for("update");
    mergedLive = (await tx.select({ id: memberships.id }).from(memberships).where(and(eq(memberships.memberId, mergedId), liveMembership(now))).limit(1)).length > 0;
    survivorLive = (await tx.select({ id: memberships.id }).from(memberships).where(and(eq(memberships.memberId, survivorId), liveMembership(now))).limit(1)).length > 0;
    if (survivorLive && mergedLive) throw new ServiceError("invalid", "Both records hold a current membership. Cancel one of them before merging.");
    if (mergedLive && !mergedLiveAtCheckoutClose) throw new ServiceError("invalid", "The membership changed during the merge. Try again shortly.");
    if (mergedLive && survivor.filingState === "archived") throw new ServiceError("invalid", "Reinstate the archived record before merging a current membership into it.");
    // Addresses are read after the membership lock, the order every writer takes.
    const both = await tx.select({ id: members.id, email: members.email }).from(members).where(inArray(members.id, [survivorId, mergedId])).orderBy(members.id).for("update");
    const keptNow = both.find((m) => m.id === survivorId);
    const goneNow = both.find((m) => m.id === mergedId);
    if (keptNow && goneNow) {
      formerAudience = await formerAddressAudience(goneNow.email, keptNow.email);
      mergedEmail = goneNow.email;
    }
    const theirs = await supersededMandateIds(mergedId, null, tx);
    const ours = await supersededMandateIds(survivorId, null, tx);
    mergedMandates = survivorLive ? theirs.filter((id) => !ours.includes(id)) : mergedLive ? ours.filter((id) => !theirs.includes(id)) : [];
    for (const subscriptionId of mergedMandates) mandateJobs.push(await queueMergeMandate(tx, survivorId, subscriptionId));

    // 1. Copy the chosen profile fields from the merged record onto the survivor.
    for (const c of cols) {
      await tx.execute(sql`update members set ${sql.raw(`"${c}"`)} = (select ${sql.raw(`"${c}"`)} from members where id = ${mergedId}) where id = ${survivorId}`);
    }

    // 1a. A field the survivor leaves EMPTY is filled from the merged record;
    //     a filled one never changes. Names, email and sign-in stay the
    //     survivor's. The home address comes whole, and only when the survivor
    //     has none of it.
    for (const c of FILLABLE) {
      const col = sql.raw(`"${c}"`);
      const done = await tx.execute(sql`
        update members s set ${col} = m.${col}
        from members m
        where s.id = ${survivorId} and m.id = ${mergedId}
          and coalesce(nullif(s.${col}, ''), '') = ''
          and coalesce(nullif(m.${col}, ''), '') <> ''
        returning s.id`);
      if (done.length > 0) filled.push(c);
    }
    const none = (t: string) => sql.join(HOME_LINES.map((c) => sql`nullif(${sql.raw(`${t}."${c}"`)}, '')`), sql`, `);
    const homeDone = await tx.execute(sql`
      update members s set ${sql.join(HOME_ADDRESS.map((c) => sql`${sql.raw(`"${c}"`)} = m.${sql.raw(`"${c}"`)}`), sql`, `)}
      from members m
      where s.id = ${survivorId} and m.id = ${mergedId}
        and coalesce(${none("s")}) is null
        and coalesce(${none("m")}) is not null
      returning s.id`);
    if (homeDone.length > 0) {
      filled.push("home address");
      homeCopied = true;
    }

    // The later of their own newsletter yeses, unless a refusal either record
    // holds came after it. Bringing an archived contact back still asks that
    // the address is theirs (mailchimp-sync.ts).
    await tx.execute(sql`
      update members s set newsletter_opt_in_at = m.newsletter_opt_in_at
      from members m
      where s.id = ${survivorId} and m.id = ${mergedId}
        and m.newsletter_opt_in_at > coalesce(s.newsletter_opt_in_at, '-infinity')
        and m.newsletter_opt_in_at > coalesce(greatest(s.unsubscribed_at, m.unsubscribed_at), '-infinity')`);

    // 1b. A marketing refusal the merged record RECORDED (`unsubscribed_at`)
    //     binds the survivor unless the survivor consented after it. A bare
    //     `false` is not a refusal: a booking contact has one without being
    //     asked. The survivor's consent date stays, as the evidence it was.
    //     An undated import's time stamp is not "after" anything.
    await tx.execute(sql`
      update members s
      set marketing_opt_in = false, unsubscribed_at = greatest(s.unsubscribed_at, m.unsubscribed_at)
      from members m
      where s.id = ${survivorId} and m.id = ${mergedId} and m.unsubscribed_at is not null
        and (s.marketing_opt_in_at is null
          or (m.marketing_opt_in_source is distinct from ${SOURCE_UNDATED_UNSUBSCRIBE} and m.unsubscribed_at > s.marketing_opt_in_at))`);

    // 1b′. Their newsletter yes comes across, with its own date and source,
    //      when the survivor has no answer of its own: never asked, or only a
    //      tick from a join never proved. A no on either record wins, and an
    //      unproved tick is not a yes. Before step 2 moves the category rows.
    await tx.execute(sql`
      update members s
      set marketing_opt_in = true, marketing_opt_in_at = m.marketing_opt_in_at, marketing_opt_in_source = m.marketing_opt_in_source
      from members m
      where s.id = ${survivorId} and m.id = ${mergedId}
        and m.marketing_opt_in and m.marketing_opt_in_source is not null and m.marketing_opt_in_source <> ${SOURCE_UNPROVEN_JOIN} and m.filing_state <> 'archived'
        and (not s.marketing_opt_in or s.marketing_opt_in_source = ${SOURCE_UNPROVEN_JOIN})
        and s.marketing_opt_in_at is null and s.unsubscribed_at is null and m.unsubscribed_at is null and s.filing_state <> 'archived'
        and not exists (select 1 from member_email_prefs p where p.member_id in (s.id, m.id) and p.category = 'newsletter')`);

    // 1c. A person has at most one open period, and the one that stays open
    //     is the current membership's. The other side's ends now, before step
    //     3 moves the periods: the merged record's, unless its membership is
    //     the current one, when the survivor's (the nightly run not yet caught
    //     up) closes instead.
    await tx.execute(sql`
      update membership_periods
      set ended_at = greatest(started_at, now()), ended_reason = 'records merged', updated_at = now()
      where member_id = ${mergedLive ? survivorId : mergedId} and ended_at is null`);

    // 1d. The membership: the survivor's current one stands and the merged
    //     record's rows (lapsed or pending, none current) go, with the tier
    //     changes that hang off them. Otherwise step 3 moves them all, and the
    //     Stripe customer goes with a current one so card and invoice events,
    //     which carry only the customer, find the survivor.
    if (survivorLive) {
      // The history survives: a lapsed or cancelled row's start is the person's
      // first-joined date (`firstJoinedByMember`), so where no period of the
      // merged record overlaps its span, one is written for it before the row
      // goes; where periods overlap it but it began before all of them, the
      // head up to the earliest of them is written. A pending row never became
      // a membership, so it writes none. The periods move in step 3.
      await tx.execute(sql`
        insert into membership_periods (member_id, tier_id, started_at, ended_at, ended_reason, source)
        select ${mergedId}, x.tier_id, x.started_at, coalesce(o.first_start, x.ended_at), 'records merged', 'harbour'
        from (
          select ms.tier_id, ms.started_at, greatest(ms.started_at, coalesce(ms.cancel_at, ms.current_period_end, ms.started_at)) as ended_at
          from memberships ms
          where ms.member_id = ${mergedId} and ms.started_at is not null and ms.status in ('lapsed', 'cancelled')
        ) x
        left join lateral (
          select count(*) as n, min(p.started_at) as first_start
          from membership_periods p
          where p.member_id = ${mergedId} and p.started_at < x.ended_at and coalesce(p.ended_at, 'infinity'::timestamptz) > x.started_at
        ) o on true
        where o.n = 0 or x.started_at < o.first_start`);
      await tx.delete(memberships).where(eq(memberships.memberId, mergedId));
    } else {
      // A current membership's customer may displace the survivor's old one.
      // Keep that customer on the merged record for late invoices and erasure.
      // Read both old values in one statement, before either is overwritten.
      await tx.execute(sql`
        update members target
        set stripe_customer_id = case when target.id = s.id then m.stripe_customer_id else s.stripe_customer_id end
        from members s, members m
        where s.id = ${survivorId} and m.id = ${mergedId} and m.stripe_customer_id is not null
          and (s.stripe_customer_id is null or ${mergedLive})
          and (target.id = s.id or (target.id = m.id and s.stripe_customer_id <> m.stripe_customer_id))`);
    }

    // 2. Dedupe the unique-keyed tables (delete merged rows that would collide),
    //    then re-point the rest. `=` is false for a null key, so a row with
    //    nothing in the key column never collides and simply moves.
    for (const { ref: [table, column], key } of DEDUPED) {
      const col = sql.raw(`"${column}"`);
      const same = sql.join(
        [sql`s.${col} = ${survivorId}`, ...key.map((k) => sql`s.${sql.raw(`"${k}"`)} = m.${sql.raw(`"${k}"`)}`)],
        sql` and `,
      );
      await tx.execute(sql`delete from ${sql.raw(table)} m where m.${col} = ${mergedId} and exists (select 1 from ${sql.raw(table)} s where ${same})`);
      await tx.execute(sql`update ${sql.raw(table)} set ${col} = ${survivorId} where ${col} = ${mergedId}`);
    }

    // 3. Re-point every other reference straight onto the survivor.
    for (const [table, col] of MOVED) {
      await tx.execute(sql`update ${sql.raw(table)} set ${sql.raw(`"${col}"`)} = ${survivorId} where ${sql.raw(`"${col}"`)} = ${mergedId}`);
    }

    // 3b. Lists of ids with no foreign key (ID_LISTS). A campaign not yet sent
    //     reads its hand-picked people at send time, and a merged id is a
    //     deleted record, so the person would silently drop out of it. The
    //     survivor takes their place, once, where they stood. From `starting`
    //     the recipients are already queued (email_recipients, above), but a
    //     countdown cancelled goes back to draft and resolves them again.
    await tx.execute(sql`
      update email_campaigns c
      set audience_member_ids = (
        select jsonb_agg(d.id order by d.pos)
        from (
          select distinct on (r.id) r.id, r.pos
          from (
            select case when e.value = ${mergedId}::text then ${survivorId}::text else e.value end as id, e.pos
            from jsonb_array_elements_text(c.audience_member_ids) with ordinality as e(value, pos)
          ) r
          order by r.id, r.pos
        ) d
      )
      where c.status in ('draft', 'starting') and c.audience_member_ids @> ${JSON.stringify([mergedId])}::jsonb`);

    // 3c. A contact who now holds a membership is filed as a member.
    await tx
      .update(members)
      .set({ filingState: "member" })
      .where(
        and(
          eq(members.id, survivorId),
          eq(members.filingState, "contact"),
          exists(tx.select({ one: sql`1` }).from(memberships).where(eq(memberships.memberId, survivorId))),
        ),
      );

    // 4. Drop the merged record's singular rows (survivor keeps theirs). Their
    //    keys end first, so an email one scheduled goes back to a draft rather
    //    than going out in the survivor's name (`scheduled_by` moved above).
    const { withdrawAiAccess } = await import("./api-keys.js");
    await withdrawAiAccess(tx, mergedId);
    for (const table of DROPPED) {
      await tx.execute(sql`delete from ${sql.raw(table)} where member_id = ${mergedId}`);
    }

    // 5. Audit note on the survivor, then soft-delete the merged record — and
    //    tombstone its (globally unique) email so the address is freed for reuse.
    //    `merged_into_id` points it at the survivor: erasing the survivor erases
    //    it too (services/member-erase.ts). Anything already merged into the
    //    merged record keeps pointing at it, so the chain stays whole.
    const name = nameOf(merged) || "(no name)";
    await tx.execute(sql`insert into member_notes (member_id, body, author) values (${survivorId}, ${`Merged in duplicate record: ${name} <${merged.email}> (was id ${mergedId}).${filled.length ? ` Filled in from it: ${filled.join(", ")}.` : ""}${mergedMandates.length ? ` Stripe subscriptions to end: ${mergedMandates.join(", ")}.` : ""}`}, ${"Merge"})`);
    // Changing the address and setting the pointer together also preserves
    // unclaimed proposals under the old address (members_preserve_guest_proposals).
    // `deleted_at is null` because the check above ran outside this transaction:
    // a merge of the same record that committed since then wins, and this one
    // rolls back whole rather than leaving its data on one survivor and its
    // pointer on another.
    const soft = await tx
      .update(members)
      .set({ deletedAt: sql`now()`, email: `merged+${mergedId}@deleted.invalid`, mergedIntoId: survivorId })
      .where(and(eq(members.id, mergedId), isNull(members.deletedAt)))
      .returning({ id: members.id });
    if (soft.length === 0) throw new ServiceError("not_found", "One of the records doesn’t exist (or is already merged).");
    if (formerAudience) await rememberFormerAddress(tx, formerAudience, survivorId, mergedEmail, mergedId);
  });
  if (formerAudience) await archiveFormerAddresses(survivorId);

  // Durable before the merge committed. Try promptly, but a process exit or a
  // Stripe failure leaves the scheduled sweep to finish the work.
  for (const jobId of mandateJobs) {
    try {
      await attemptMergeMandate(jobId);
    } catch (err) {
      console.error("[merge] mandate cancellation will be retried", err);
    }
  }

  // The copied home address is placed as any saved one is (never throws).
  if (homeCopied) {
    const [home] = await db.select({ postcode: members.postcode, town: members.town, country: members.country }).from(members).where(eq(members.id, survivorId));
    if (home) {
      const { placeHomeAddress } = await import("./home-address.js");
      await db.update(members).set(await placeHomeAddress(home)).where(eq(members.id, survivorId));
    }
  }

  // Irreversible: one person's record is gone and their data now sits under
  // another id. The note on the survivor already says so for staff; this is the
  // machine-readable half, and it's outside the transaction because a failed audit
  // write must never roll back a completed merge.
  const { recordAudit } = await import("./audit.js");
  await recordAudit({
    actor,
    action: "member.merged",
    subjectId: survivorId,
    detail: { mergedId, copiedColumns: [...copyColumns, ...filled] },
  });
  // A staff record merged away loses its roles with its sign-in, and no role
  // change is written: the superadmins are told here (services/staff-change-notice.ts).
  const mergedRoles = rolesFrom(merged.held).roles;
  if (mergedRoles.length > 0) {
    const { noticeStaffRecordEnded } = await import("./staff-change-notice.js");
    void noticeStaffRecordEnded({ actor, kind: "merged", name: nameOf(merged), roles: mergedRoles, email: merged.email });
  }
}
