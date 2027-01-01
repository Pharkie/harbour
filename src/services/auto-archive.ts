import { and, eq, exists, gte, isNull, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { appSettings, auditLog, erasureRequests, members, membershipTiers, memberships } from "../db/schema/index.js";
import { archiveMemberSystem, type ArchiveResult } from "./member-archive.js";
import { currentMembershipFirst } from "./membership-check.js";
import { tierNeverExpires } from "../lib/membership-tiers.js";
import { isStaffRole } from "../lib/capabilities.js";
import { lapseArchiveReason } from "../lib/lapse-archive.js";
import { recordAudit } from "./audit.js";
import { heldRoles, rolesFrom } from "./staff-roles.js";
import { nameOf } from "../lib/member-name.js";

// The auto-archive job — design Rev B §29, eligibility pinned by §34.
//
// It acts without anybody clicking, so its rule is the conservative one below.
//
// No email is sent. Archiving is a filing decision, and a message about it would
// be the Society's first contact with that person in two years (§29).

/**
 * What the job did AND what it declined to do.
 *
 * The report is not telemetry, it is half the requirement: a job that silently
 * passes over people is as bad as one that wrongly archives them. Every skip is
 * counted by reason, so the office can see the shape of what the rule cannot
 * reach rather than inferring it from a number that moved less than expected.
 */
export type AutoArchiveReport = {
  archived: number;
  /** Of `archived`, those filed away because an erasure request is open. */
  forErasure: number;
  skipped: {
    /** Lapsed, but no end date at all — not archivable by ANY rule. */
    noEndDate: number;
    /** End date exists but is in the future, or not yet far enough past. */
    notDueYet: number;
    /** Honorary and life members: a tier that bills nothing never expires. */
    exempt: number;
    /** Holds a staff role: archiving ends sign-in, so only a superadmin may. */
    staff: number;
    /** An old membership ended, but a later one is still live: the archive
     *  refused it (`still_a_member`), so it is not counted as archived. */
    stillMember: number;
    /** Brought back within the period by the link emailed after a journal
     *  purchase: filing them again would undo it at the next run. */
    boughtBack: number;
  };
  /** The configured period this run used. */
  afterMonths: number;
  /** Names, capped, so the Activity line stays readable. */
  sample: string[];
};

/** `pricePennies` is the TIER's price: nil means the membership was granted,
 *  not sold, so it never expires — see lib/membership-tiers.ts. */
type Candidate = { id: string; fullName: string | null; firstName: string; lastName: string; role: string; pricePennies: number | null; endsAt: Date | null; openErasure: boolean; boughtBack: boolean };
type Verdict = "archive" | "erasure" | "noEndDate" | "notDueYet" | "exempt" | "staff" | "boughtBack";

const SAMPLE_CAP = 10;

/**
 * 🛑 THE ELIGIBILITY RULE, and it is deliberately conservative (§34).
 *
 * Archive only where an end date EXISTS, and is more than the configured months
 * past, and no exemption applies. Everything else is skipped and counted.
 *
 * A job that read a NULL end date as "lapsed long ago" would take people out of
 * the directory and every mailing and disable their sign-in on the strength of a
 * missing field. The imported data carries hundreds of lapsed records with no
 * end date or one in the FUTURE, so that guess would remove hundreds of people,
 * the class of accident bulk delete was removed to avoid.
 *
 * Those records are not a fault in this job. They surface in People's
 * **Lapsed** bucket and the office works through them; the dates get
 * backfilled from WordPress at cut-over (docs/cut-over.md step 2).
 *
 * 🛑 NEVER A STAFF LOGIN. Archiving ends sign-in, which for a staff record is
 * superadmin-only (services/staff-logins.ts), and a job that archived the only
 * superadmin would leave Harbour with none. Whatever their own membership did,
 * a record holding a staff role stays.
 *
 * A RECORD THE PURCHASE LINK BROUGHT BACK (`reinstateMemberForPurchase`) stays
 * for the period from then: their membership still ended long ago, so the next
 * run would otherwise file them again. A purchase alone does not keep anybody.
 *
 * AN OPEN ERASURE REQUEST does not wait for the period. Logging one archives
 * the record at once (services/erasure-requests.ts) unless the membership is
 * still live, which the archive refuses; this files the record away at the
 * first run after that membership ends, with no period, end date or
 * exemption to wait for. If they renewed meanwhile the archive refuses again
 * (`stillMember`). The request itself stays open: archiving is not erasure,
 * and staff carry that out and record it as completed.
 */
function verdictFor(c: Candidate, cutoff: Date): Verdict {
  if (isStaffRole(c.role)) return "staff";
  if (c.openErasure) return "erasure";
  if (tierNeverExpires(c.pricePennies)) return "exempt";
  if (!c.endsAt) return "noEndDate";
  if (c.endsAt >= cutoff) return "notDueYet";
  if (c.boughtBack) return "boughtBack";
  return "archive";
}

async function candidates(now: Date): Promise<{ rows: Candidate[]; afterMonths: number; cutoff: Date }> {
  const [cfg] = await db.select({ months: appSettings.autoArchiveAfterMonths }).from(appSettings).limit(1);
  const afterMonths = cfg?.months ?? 24;
  const cutoff = new Date(now);
  cutoff.setMonth(cutoff.getMonth() - afterMonths);
  // Every not-yet-archived person holding a lapsed or cancelled membership. The
  // refusals are decided in code rather than in the WHERE clause, because rows
  // the rule REFUSES have to be counted — and a query that filters them out
  // cannot count them.
  const rows = await db
    .select({
      id: members.id,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
      held: heldRoles,
      pricePennies: membershipTiers.pricePennies,
      endsAt: memberships.currentPeriodEnd,
      openErasure: exists(
        db
          .select({ id: erasureRequests.id })
          .from(erasureRequests)
          .where(and(eq(erasureRequests.memberId, members.id), isNull(erasureRequests.dischargedAt))),
      ).mapWith(Boolean),
      boughtBack: exists(
        db
          .select({ id: auditLog.id })
          .from(auditLog)
          .where(and(eq(auditLog.subjectId, members.id), eq(auditLog.action, "member.reinstated"), sql`${auditLog.detail}->>'via' = 'purchase-link'`, gte(auditLog.createdAt, cutoff))),
      ).mapWith(Boolean),
    })
    .from(members)
    .innerJoin(memberships, eq(memberships.memberId, members.id))
    .leftJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(
      and(
        eq(members.filingState, "member"),
        isNull(members.deletedAt),
        or(eq(memberships.status, "lapsed"), eq(memberships.status, "cancelled")),
      ),
    )
    // Their current row first (`currentMembershipFirst`), so somebody holding
    // two ended memberships is judged by the more recent one, not by whichever
    // row Postgres returns first.
    .orderBy(members.id, currentMembershipFirst(now));
  return { rows: rows.map(({ held, ...r }) => ({ ...r, role: rolesFrom(held).role })), afterMonths, cutoff };
}

/** Walk the candidates once, applying `verdictFor`, and hand each archivable
 *  one to `onArchive`. Only an archive that happened is counted as one. */
async function walk(now: Date, onArchive: (c: Candidate, reason: string) => Promise<ArchiveResult>): Promise<AutoArchiveReport> {
  const { rows, afterMonths, cutoff } = await candidates(now);

  const report: AutoArchiveReport = { archived: 0, forErasure: 0, skipped: { noEndDate: 0, notDueYet: 0, exempt: 0, staff: 0, stillMember: 0, boughtBack: 0 }, afterMonths, sample: [] };
  const seen = new Set<string>();

  for (const r of rows) {
    // Somebody can hold more than one lapsed membership; decide once per person.
    if (seen.has(r.id)) continue;
    seen.add(r.id);

    const verdict = verdictFor(r, cutoff);
    if (verdict !== "archive" && verdict !== "erasure") {
      report.skipped[verdict] += 1;
      continue;
    }
    // The erasure reason is the one logging the request writes, so the record
    // reads the same whether it was archived then or once the membership ended.
    const result = await onArchive(r, verdict === "erasure" ? "Erasure request logged" : lapseArchiveReason(afterMonths));
    if (!result.ok) {
      // `not_found` cannot happen to a row this walk just read; `still_a_member`
      // is somebody whose old membership ended beside a live one.
      if (result.reason === "still_a_member") report.skipped.stillMember += 1;
      continue;
    }
    report.archived += 1;
    if (verdict === "erasure") report.forErasure += 1;
    if (report.sample.length < SAMPLE_CAP) report.sample.push(nameOf(r));
  }
  return report;
}

/** File away memberships that lapsed longer ago than the configured period,
 *  and any whose holder has an open erasure request once the membership ends. */
export async function runAutoArchive(now: Date = new Date()): Promise<AutoArchiveReport> {
  const report = await walk(now, async (c, reason) =>
    // The system path: no actor, and `archived_by` left null, because the record
    // must not name a staff member for something nobody decided. It shares the
    // write with the staff path, so the §29 consent-clearing is applied once.
    archiveMemberSystem(c.id, { reason }),
  );

  // ONE Activity line per batch, not one per person (§29). A run that archived
  // forty people should be one entry the office can read, not forty that bury
  // everything else that happened that day.
  await recordAudit({
    actor: null,
    action: "member.archived",
    subjectId: null,
    subjectLabel: `Auto-archive: ${report.archived} archived, ${Object.values(report.skipped).reduce((a, b) => a + b, 0)} skipped`,
    detail: { ...report, automatic: true },
  });

  return report;
}
