import { and, asc, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { db } from "../db/client.js";
import { nameOf } from "../lib/member-name.js";
import {
  accreditationAdminItems,
  accreditationReviews,
  accreditationSubmissions,
  cpdEntries,
  members,
  reaccreditationSummaryYears,
  supervisionArrangements,
} from "../db/schema/index.js";
import {
  fiveYearFlags,
  fiveYearTotals,
  summaryYears,
  wordCount,
  type FiveYearInput,
  type FiveYearView,
  type HeldRenewal,
  type RenewalKind,
} from "../lib/reaccreditation.js";
import {
  CLIENT_SUPERVISION_HOURS_MIN,
  CPD_ACTIVITY_TYPES,
  CPD_MIN_ANNUAL,
  CPD_MIN_FIVE_YEAR,
  clientSupervisionHours,
} from "../lib/cpd.js";
import { periodLabel, type UkcpRound } from "../lib/registration-cycle.js";

// The shape of a renewal as its screens read it: the view types, the
// approval checklist, and the assembly of one submission's full view.

export const ACTIVITY = new Map(CPD_ACTIVITY_TYPES.map((a) => [a.type, a]));
export const FREQUENCY_LABEL: Record<string, string> = { weekly: "Weekly", fortnightly: "Fortnightly", monthly: "Monthly", other: "Other" };
export const SETTING_LABEL: Record<string, string> = { private: "Private practice", institutional: "Institutional" };

export type CpdEntryView = {
  id: string;
  type: number;
  category: "A" | "B";
  label: string;
  date: string | null;
  hours: number;
  description: string | null;
  evidence: string | null;
  /** An attached evidence file (download via the url), or null. */
  evidenceFile: { name: string; url: string; mime: string | null } | null;
  /** True when this line was auto-credited from an attended Society event — read-only
   *  and non-removable (attendance is the evidence). */
  eventSourced: boolean;
};
/** `fiveYearCycles` is how many registration years the rolling window actually
 *  holds (1-5). Reaccreditation is every 5 years, so a member three cycles in is
 *  not short of the 250h total; there is simply not five years to total yet. */
export type CpdTotals = { categoryA: number; categoryB: number; combined: number; minAnnual: number; meetsAnnual: boolean; fiveYear: number; minFiveYear: number; fiveYearCycles: number };
export type SupervisionView = {
  id: string;
  setting: string;
  settingLabel: string;
  supervisorName: string;
  supervisorEmail: string | null;
  supervisorPhone: string | null;
  fromDate: string | null;
  toDate: string | null;
  totalHours: number;
  frequency: string;
  frequencyLabel: string;
  confirmed: boolean;
  /** When the arrangement was confirmed (ISO), for the officer's audit ("confirmed at …"). */
  confirmedAt: string | null;
  hasToken: boolean;
  /** The request went: its email reached the send, so the supervisor has the
   *  link (`confirmation_sent_to` set). False while a request is minted but
   *  could not be sent, so no screen says "sent" about one that failed. */
  requestSent: boolean;
  /** How the arrangement was confirmed: a supervisor email reply, or a written
   *  confirmation the member uploaded. Null while still awaiting confirmation. */
  confirmedVia: "reply" | "letter" | null;
  /** The uploaded written confirmation, when that's how it was confirmed. */
  confirmationFile: { name: string; url: string } | null;
  /** The member who confirmed from the emailed link, when the address it went to
   *  is theirs. Staff views only: the member's own view always carries null. */
  confirmedBy: { id: string; name: string } | null;
};

/** One sign-off a member gave: the supervision hours they confirmed for another
 *  member's renewal, at the moment they confirmed them. An event, not a
 *  relationship: Harbour does not record who supervises whom, and the member may
 *  have changed supervisor since. */
export type SupervisionConfirmationGiven = {
  arrangementId: string;
  /** The member whose hours were confirmed. */
  memberId: string;
  memberName: string;
  year: number;
  periodLabel: string;
  totalHours: number;
  fromDate: string | null;
  toDate: string | null;
  confirmedAt: string;
};
/** answer: null = not yet answered, true = yes (detail expected), false = no. */
export type DeclarationView = { key: string; label: string; answer: boolean | null; detail: string | null };
export type ReviewView = { id: string; decision: string; note: string | null; officer: string | null; when: string };
/** A Registration-Officer addition to a renewal: a private note, or a member-
 *  visible item (description + optional attached file). The member view only ever
 *  receives the visible ones; the officer view receives all. */
export type AdminItemView = { id: string; visibleToMember: boolean; body: string; file: { name: string; url: string } | null; officer: string | null; when: string };
/** One row of the approval checklist (docs/cpd-requirements.md §"the checklist"):
 *  a required item with a derived status the member + officer both see. */
export type ChecklistItem = { key: string; label: string; status: "met" | "unmet"; detail: string };
export type AccreditationView = {
  id: string;
  year: number;
  /** The UKCP round the year belongs to, which sets its dates. */
  round: UkcpRound;
  /** Annual, or the five-year re-accreditation in one of the member's
   *  five-year years. */
  kind: RenewalKind;
  periodLabel: string;
  status: string;
  /** `firstRegistered` is the member's, from the UKCP register, whichever year
   *  this is; `otherColleges` is this submission's answer. */
  ukcp: { firstRegistered: string | null; otherColleges: string | null };
  insurance: { provider: string | null; policyNo: string | null; expiry: string | null; evidenceFile: { name: string; url: string } | null };
  clientHours: {
    privateClient: number;
    privateSupervisionProvided: number;
    privateSupervisionPeer: number;
    institutionName: string | null;
    institutionRole: string | null;
    institutionalClient: number;
  };
  cpd: CpdEntryView[];
  cpdTotals: CpdTotals;
  supervision: SupervisionView[];
  declarations: DeclarationView[];
  declarationSignedAt: string | null;
  fee: { amountPennies: number; paid: boolean; paidAt: string | null };
  reviews: ReviewView[];
  /** Officer additions. All of them for the admin view; only the member-visible
   *  ones for the member's own view (getOwnAccreditation strips the rest). */
  adminItems: AdminItemView[];
  /** Derived readiness checklist — the renewal's required items + their status. */
  checklist: ChecklistItem[];
  /** The five-year re-accreditation's own parts; null on an annual renewal. */
  fiveYear: FiveYearView | null;
};

export const sum = (ns: number[]) => Math.round(ns.reduce((s, n) => s + n, 0) * 10) / 10;

/** The subset of an assembled view the checklist actually reads. Kept narrow (and
 *  structural) so the review queue can build it from batched aggregates without
 *  assembling every full form per row — see listSubmissionsForReview. */
type ChecklistInput = {
  insurance: Pick<AccreditationView["insurance"], "provider" | "policyNo" | "expiry" | "evidenceFile">;
  clientHours: Pick<AccreditationView["clientHours"], "privateClient" | "institutionalClient" | "privateSupervisionProvided" | "privateSupervisionPeer">;
  cpd: ReadonlyArray<Pick<CpdEntryView, "hours" | "evidenceFile" | "eventSourced">>;
  cpdTotals: Pick<AccreditationView["cpdTotals"], "minAnnual" | "meetsAnnual" | "combined" | "fiveYear" | "minFiveYear" | "fiveYearCycles">;
  supervision: ReadonlyArray<Pick<SupervisionView, "confirmed">>;
  declarationSignedAt: AccreditationView["declarationSignedAt"];
  fee: Pick<AccreditationView["fee"], "amountPennies" | "paid">;
};

/** Derive the approval checklist from an assembled view. Pure — the same logic
 *  the member sees (what's outstanding) and the officer sees (is it approvable).
 *  Mirrors the required items in docs/cpd-requirements.md, with the hour
 *  thresholds (160 client and supervision hours a year, 250 CPD hours over five)
 *  as constants in lib/cpd.ts rather than typed in twice. */
export function submissionChecklist(v: ChecklistInput): ChecklistItem[] {
  // An attached file evidences a manual line; for a Society-event line, attendance is.
  const evidencedHours = sum(v.cpd.filter((e) => e.evidenceFile || e.eventSourced).map((e) => e.hours));
  const confirmedSup = v.supervision.filter((s) => s.confirmed).length;
  const hours = clientSupervisionHours(v.clientHours);
  // Order mirrors the form: declarations → insurance → hours → supervision →
  // CPD (the longest, hardest bit, last) → fee (paid as part of submission, last).
  return [
    {
      key: "declarations",
      label: "Declaration signed",
      status: v.declarationSignedAt ? "met" : "unmet",
      detail: v.declarationSignedAt ? "Signed on submission" : "Signed when the renewal is submitted",
    },
    {
      key: "insurance",
      label: "Professional indemnity insurance",
      status: v.insurance.provider && v.insurance.policyNo && v.insurance.expiry && v.insurance.evidenceFile ? "met" : "unmet",
      detail: !v.insurance.provider || !v.insurance.policyNo || !v.insurance.expiry
        ? "Provider, policy number and expiry required"
        : !v.insurance.evidenceFile
          ? `${v.insurance.provider}, expires ${v.insurance.expiry} · attach the certificate`
          : `${v.insurance.provider}, expires ${v.insurance.expiry} · certificate attached`,
    },
    {
      // The Society's 160, the warning: a renewal under it submits and is flagged
      // for the Registration Officer. UKCP's floor of 50 is the submit gate
      // (submitOwnAccreditation and the wizard's Hours step), not an item here.
      key: "client-hours",
      label: "Client & supervision hours",
      status: hours >= CLIENT_SUPERVISION_HOURS_MIN ? "met" : "unmet",
      detail: `${hours}h of ${CLIENT_SUPERVISION_HOURS_MIN}h`,
    },
    {
      key: "supervision",
      label: "Supervision confirmed",
      status: v.supervision.length > 0 && confirmedSup === v.supervision.length ? "met" : "unmet",
      detail: v.supervision.length === 0 ? "No supervision arrangements listed" : `${confirmedSup} of ${v.supervision.length} confirmed`,
    },
    {
      key: "cpd-hours",
      label: `CPD (${v.cpdTotals.minAnnual} hours)`,
      status: v.cpdTotals.meetsAnnual ? "met" : "unmet",
      detail: `${v.cpdTotals.combined}h of ${v.cpdTotals.minAnnual}h`,
    },
    {
      key: "cpd-evidence",
      label: `CPD evidence (${v.cpdTotals.minAnnual}h evidenced)`,
      status: evidencedHours >= v.cpdTotals.minAnnual ? "met" : "unmet",
      detail: `${evidencedHours}h evidenced by an attached file`,
    },
    {
      // The rolling total UKCP reaccredits on every 5 years. Judged only once
      // the window holds five cycles; before that the figure is shown with the
      // count, because a member two years in has not fallen short of anything.
      key: "cpd-five-year",
      label: `CPD over five years (${v.cpdTotals.minFiveYear}h)`,
      status: v.cpdTotals.fiveYear >= v.cpdTotals.minFiveYear || v.cpdTotals.fiveYearCycles < 5 ? "met" : "unmet",
      detail:
        v.cpdTotals.fiveYearCycles < 5
          ? `${v.cpdTotals.fiveYear}h of ${v.cpdTotals.minFiveYear}h · ${v.cpdTotals.fiveYearCycles} of 5 cycles on record`
          : `${v.cpdTotals.fiveYear}h of ${v.cpdTotals.minFiveYear}h`,
    },
    {
      key: "fee",
      label: "Registration fee paid",
      status: v.fee.paid ? "met" : "unmet",
      detail: v.fee.paid ? "Paid" : `£${(v.fee.amountPennies / 100).toFixed(0)}, not yet paid`,
    },
  ];
}

export type SubmissionRow = typeof accreditationSubmissions.$inferSelect;

/** The four disclosure declarations, from the submission row. Shared by the full
 *  form assembly and the review queue so the labels live in one place. */
export function declarationsFor(sub: SubmissionRow): DeclarationView[] {
  return [
    { key: "declComplaints", label: "Complaints made against them", answer: sub.declComplaints, detail: sub.declComplaintsDetail },
    { key: "declDisciplined", label: "Disciplined by a professional body", answer: sub.declDisciplined, detail: sub.declDisciplinedDetail },
    { key: "declCriminal", label: "Criminal offence / caution", answer: sub.declCriminal, detail: sub.declCriminalDetail },
    { key: "declSuspended", label: "Suspended or practice-restricted", answer: sub.declSuspended, detail: sub.declSuspendedDetail },
  ];
}

/** Assemble the full form view (CPD, supervision, declarations, reviews) from a
 *  submission row. Shared by the admin read and the member self-service read —
 *  the caller owns authorization; this is pure assembly. */
export async function buildView(sub: SubmissionRow): Promise<AccreditationView> {
  const entries = await db.select().from(cpdEntries).where(eq(cpdEntries.submissionId, sub.id)).orderBy(asc(cpdEntries.activityType));
  const cpd: CpdEntryView[] = entries.map((e) => {
    const meta = ACTIVITY.get(e.activityType);
    return {
      id: e.id,
      type: e.activityType,
      category: meta?.category ?? "A",
      label: meta?.label ?? `Activity ${e.activityType}`,
      date: e.activityDate,
      hours: e.hours,
      description: e.description,
      evidence: e.evidence,
      evidenceFile: e.evidenceKey ? { name: e.evidenceName ?? "evidence", url: `/api/accreditation/evidence/${e.id}`, mime: e.evidenceMime } : null,
      eventSourced: e.eventId != null,
    };
  });
  const categoryA = sum(cpd.filter((e) => e.category === "A").map((e) => e.hours));
  const categoryB = sum(cpd.filter((e) => e.category === "B").map((e) => e.hours));
  const combined = sum([categoryA, categoryB]);

  // Rolling 5-year CPD total across the member's submissions ending this year,
  // plus how many cycles that window actually holds. Driven from the submissions
  // (LEFT joined to entries) rather than from the entries, so a cycle with no CPD
  // logged still counts as a cycle on record. A five-year re-accreditation
  // totals its own five years instead (below).
  const window = await db
    .select({ year: accreditationSubmissions.year, status: accreditationSubmissions.status, type: cpdEntries.activityType, hours: cpdEntries.hours })
    .from(accreditationSubmissions)
    .leftJoin(cpdEntries, eq(cpdEntries.submissionId, accreditationSubmissions.id))
    .where(and(eq(accreditationSubmissions.memberId, sub.memberId), gte(accreditationSubmissions.year, sub.year - 4), lte(accreditationSubmissions.year, sub.year)));
  let fiveYear = sum(window.map((w) => w.hours ?? 0));
  let fiveYearCycles = new Set(window.map((w) => w.year)).size;

  const sup = await db.select().from(supervisionArrangements).where(eq(supervisionArrangements.submissionId, sub.id)).orderBy(asc(supervisionArrangements.createdAt));
  const confirmerIds = [...new Set(sup.map((s) => s.confirmedByMemberId).filter((v): v is string => v != null))];
  const confirmers = confirmerIds.length
    ? new Map(
        (await db.select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(inArray(members.id, confirmerIds))).map((m) => [
          m.id,
          nameOf(m),
        ]),
      )
    : new Map<string, string>();
  const supervision: SupervisionView[] = sup.map((s) => ({
    id: s.id,
    setting: s.setting,
    settingLabel: SETTING_LABEL[s.setting] ?? s.setting,
    supervisorName: s.supervisorName,
    supervisorEmail: s.supervisorEmail,
    supervisorPhone: s.supervisorPhone,
    fromDate: s.fromDate,
    toDate: s.toDate,
    totalHours: s.totalHours,
    frequency: s.frequency,
    frequencyLabel: FREQUENCY_LABEL[s.frequency] ?? s.frequency,
    confirmed: s.confirmedAt != null,
    confirmedAt: s.confirmedAt ? s.confirmedAt.toISOString() : null,
    hasToken: s.confirmationToken != null,
    requestSent: s.confirmationToken != null && s.confirmationSentTo != null,
    confirmedVia: s.confirmedAt != null ? (s.confirmationKey ? "letter" : "reply") : null,
    confirmationFile: s.confirmationKey ? { name: s.confirmationName ?? "confirmation", url: `/api/accreditation/supervision-confirmation/${s.id}` } : null,
    confirmedBy: confirmedByFor(s, confirmers),
  }));

  const declarations = declarationsFor(sub);

  let fiveYearPart: FiveYearView | null = null;
  if (sub.kind === "five_year") {
    const entered = await db.select().from(reaccreditationSummaryYears).where(eq(reaccreditationSummaryYears.submissionId, sub.id));
    fiveYearPart = fiveYearViewOf(
      {
        cpd,
        insuranceCoversOnline: sub.insuranceCoversOnline,
        reflection: { text: sub.reflection, file: sub.reflectionKey },
        summary: summaryYears(sub.year, sub.round, heldRenewals(window, sub.year), entered),
        clientHours: { privateClient: sub.privateClientHours, institutionalClient: sub.institutionalClientHours },
        supervision,
      },
      sub.reflectionKey ? { name: sub.reflectionName ?? "reflection", mime: sub.reflectionMime } : null,
      sub.reflectionKey || sub.reflection?.trim() ? `/api/accreditation/reflection/${sub.id}` : null,
    );
    // One five-year total on the form: the one the five-year checks judge.
    fiveYear = fiveYearPart.totals.hours;
    fiveYearCycles = 1 + fiveYearPart.summary.filter((y) => y.source !== "missing").length;
  }

  const reviewRows = await db
    .select({ id: accreditationReviews.id, decision: accreditationReviews.decision, note: accreditationReviews.note, createdAt: accreditationReviews.createdAt, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName })
    .from(accreditationReviews)
    .leftJoin(members, eq(members.id, accreditationReviews.officerId))
    .where(eq(accreditationReviews.submissionId, sub.id))
    .orderBy(desc(accreditationReviews.createdAt));
  const reviews: ReviewView[] = reviewRows.map((r) => ({
    id: r.id,
    decision: r.decision,
    note: r.note,
    officer: nameOf(r) || null,
    when: r.createdAt.toISOString().slice(0, 10),
  }));

  const itemRows = await db
    .select({ id: accreditationAdminItems.id, visibleToMember: accreditationAdminItems.visibleToMember, body: accreditationAdminItems.body, fileKey: accreditationAdminItems.fileKey, fileName: accreditationAdminItems.fileName, createdAt: accreditationAdminItems.createdAt, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName })
    .from(accreditationAdminItems)
    .leftJoin(members, eq(members.id, accreditationAdminItems.authorId))
    .where(eq(accreditationAdminItems.submissionId, sub.id))
    .orderBy(desc(accreditationAdminItems.createdAt));
  const adminItems: AdminItemView[] = itemRows.map((r) => ({
    id: r.id,
    visibleToMember: r.visibleToMember,
    body: r.body,
    file: r.fileKey ? { name: r.fileName ?? "attachment", url: `/api/accreditation/admin-item/${r.id}/file` } : null,
    officer: nameOf(r) || null,
    when: r.createdAt.toISOString().slice(0, 10),
  }));

  // The date is the member's, from the UKCP register, not the submission's: one
  // fact, set by the Registration Officer, that every year reads.
  const [registrant] = await db.select({ firstRegistered: members.ukcpFirstRegistered }).from(members).where(eq(members.id, sub.memberId)).limit(1);

  const assembled = {
    id: sub.id,
    year: sub.year,
    round: sub.round,
    kind: sub.kind,
    periodLabel: periodLabel(sub.year, sub.round),
    status: sub.status,
    ukcp: { firstRegistered: registrant?.firstRegistered ?? null, otherColleges: sub.ukcpOtherColleges },
    insurance: {
      provider: sub.insuranceProvider,
      policyNo: sub.insurancePolicyNo,
      expiry: sub.insuranceExpiry,
      evidenceFile: sub.insuranceEvidenceKey ? { name: sub.insuranceEvidenceName ?? "certificate", url: `/api/accreditation/insurance-evidence/${sub.id}` } : null,
    },
    clientHours: {
      privateClient: sub.privateClientHours,
      privateSupervisionProvided: sub.privateSupervisionProvidedHours,
      privateSupervisionPeer: sub.privateSupervisionPeerHours,
      institutionName: sub.institutionName,
      institutionRole: sub.institutionRole,
      institutionalClient: sub.institutionalClientHours,
    },
    cpd,
    cpdTotals: { categoryA, categoryB, combined, minAnnual: CPD_MIN_ANNUAL, meetsAnnual: combined >= CPD_MIN_ANNUAL, fiveYear, minFiveYear: CPD_MIN_FIVE_YEAR, fiveYearCycles },
    supervision,
    declarations,
    declarationSignedAt: sub.declarationSignedAt?.toISOString() ?? null,
    fee: { amountPennies: sub.feeAmountPennies, paid: sub.feePaid, paidAt: sub.feePaidAt?.toISOString().slice(0, 10) ?? null },
    reviews,
    adminItems,
    fiveYear: fiveYearPart,
  };
  return { ...assembled, checklist: submissionChecklist(assembled) };
}

/** The member's renewals for the years before `before`, each with its CPD,
 *  from the window's rows (one per CPD line, or one bare row for a renewal
 *  with none). */
export function heldRenewals(rows: ReadonlyArray<{ year: number; status: string; type: number | null; hours: number | null }>, before: number): HeldRenewal[] {
  const byYear = new Map<number, { year: number; status: string; cpd: { type: number; category: "A" | "B"; hours: number }[] }>();
  for (const r of rows) {
    if (r.year >= before) continue;
    const held = byYear.get(r.year) ?? { year: r.year, status: r.status, cpd: [] };
    if (r.type != null) held.cpd.push({ type: r.type, category: ACTIVITY.get(r.type)?.category ?? "A", hours: r.hours ?? 0 });
    byYear.set(r.year, held);
  }
  return [...byYear.values()];
}

/** A five-year re-accreditation's own parts, judged. */
function fiveYearViewOf(input: FiveYearInput, reflectionFile: { name: string; mime: string | null } | null, reflectionUrl: string | null): FiveYearView {
  return {
    insuranceCoversOnline: input.insuranceCoversOnline,
    reflection: { text: input.reflection.text, words: wordCount(input.reflection.text), file: reflectionFile, url: reflectionUrl },
    summary: [...input.summary],
    totals: fiveYearTotals(input.cpd, input.summary),
    flags: fiveYearFlags(input),
  };
}

/** The member link on a staff view of one arrangement: only for a confirmation
 *  that stands and came from the emailed link (a letter names nobody). */
function confirmedByFor(
  s: { confirmedAt: Date | null; confirmationKey: string | null; confirmedByMemberId: string | null },
  names: Map<string, string>,
): { id: string; name: string } | null {
  if (!s.confirmedAt || s.confirmationKey || !s.confirmedByMemberId) return null;
  const name = names.get(s.confirmedByMemberId);
  return name ? { id: s.confirmedByMemberId, name } : null;
}
