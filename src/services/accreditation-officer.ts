import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { db } from "../db/client.js";
import { UUID_RE } from "../lib/ids.js";
import { nameOf } from "../lib/member-name.js";
import {
  accreditationAdminItems,
  accreditationReviews,
  accreditationSubmissions,
  contributions,
  cpdEntries,
  memberCommunications,
  members,
  reaccreditationSummaryYears,
  supervisionArrangements,
} from "../db/schema/index.js";
import { assertCan, isSelf, ServiceError, type Actor } from "./authz.js";
import { can } from "../lib/capabilities.js";
import { baseUrl } from "../lib/env.js";
import { fiveYearTotals, summaryYears, type RenewalKind } from "../lib/reaccreditation.js";
import { deleteObject, putObject } from "./storage.js";
import { CPD_MIN_ANNUAL, CPD_MIN_FIVE_YEAR } from "../lib/cpd.js";
import { periodLabel } from "../lib/registration-cycle.js";
import { type AccreditationView, ACTIVITY, buildView, declarationsFor, heldRenewals, submissionChecklist, sum } from "./accreditation-view.js";
import { followKindCorrection } from "./accreditation-member.js";
import { EVIDENCE_EXT, MAX_CPD_EVIDENCE_BYTES } from "./accreditation-files.js";

// The Registration Officer's side: the UKCP file's reads, the review queue
// and its decisions, the fee recorded by the office, and officer additions.

/** The member's own renewal for a cycle, absolute, for an email button. */
const renewalUrl = (year: number): string => `${baseUrl()}/account/accreditation?year=${year}`;

/** The member's submission the officer most likely wants: the one awaiting review
 *  (submitted/confirmed) if any, else the latest by year. The UKCP file, read. */
export async function getSubmissionForMember(actor: Actor, memberId: string): Promise<AccreditationView | null> {
  assertCan(actor, "person.ukcp-file", "read");
  if (!UUID_RE.test(memberId)) return null;
  const [sub] = await db
    .select()
    .from(accreditationSubmissions)
    .where(eq(accreditationSubmissions.memberId, memberId))
    // Awaiting-review first, then newest cycle — so opening a member from the queue
    // lands on the renewal under review, not a later draft they've started.
    .orderBy(sql`case when ${accreditationSubmissions.status} = 'submitted' then 0 else 1 end`, desc(accreditationSubmissions.year))
    .limit(1);
  if (!sub) return null;
  return buildView(sub);
}

/** One member's renewal for a specific registration year — the full review view
 *  the officer opens from the member's renewals list / the queue. The UKCP file, read. */
export async function getSubmissionForMemberYear(actor: Actor, memberId: string, year: number): Promise<AccreditationView | null> {
  assertCan(actor, "person.ukcp-file", "read");
  if (!UUID_RE.test(memberId) || !Number.isInteger(year)) return null;
  const [sub] = await db
    .select()
    .from(accreditationSubmissions)
    .where(and(eq(accreditationSubmissions.memberId, memberId), eq(accreditationSubmissions.year, year)))
    .limit(1);
  if (!sub) return null;
  return buildView(sub);
}

/**
 * The name at the top of a renewal, for whoever may read the UKCP file. The
 * Registration officer opens no People record, so the renewal screen cannot
 * borrow the name from one. Null for an id that is no one.
 */
export async function ukcpFileHolder(actor: Actor, memberId: string): Promise<{ name: string; first: string; last: string } | null> {
  assertCan(actor, "person.ukcp-file", "read");
  if (!UUID_RE.test(memberId)) return null;
  const [m] = await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(eq(members.id, memberId)).limit(1);
  return m ? { name: nameOf(m), first: m.firstName, last: m.lastName } : null;
}

export type CpdYearSummary = {
  id: string;
  year: number;
  periodLabel: string;
  status: string;
  cpdHours: number;
  cpdMin: number;
  meetsAnnual: boolean;
  evidencedHours: number;
  feePaid: boolean;
  /** Latest review decision on this year's submission, if any. */
  decision: string | null;
  decisionAt: string | null;
};

/** A member's accreditation/CPD history, one row per registration year (newest
 *  first) — the read-only CRM view on the member record. Lighter than buildView:
 *  aggregates CPD hours per submission rather than assembling each full form.
 *  The UKCP file, read. */
export async function listSubmissionsForMember(actor: Actor, memberId: string): Promise<CpdYearSummary[]> {
  assertCan(actor, "person.ukcp-file", "read");
  if (!UUID_RE.test(memberId)) return [];
  const subs = await db
    .select()
    .from(accreditationSubmissions)
    .where(eq(accreditationSubmissions.memberId, memberId))
    .orderBy(desc(accreditationSubmissions.year));
  if (subs.length === 0) return [];
  const subIds = subs.map((s) => s.id);
  const entries = await db
    .select({ submissionId: cpdEntries.submissionId, hours: cpdEntries.hours, evidenceKey: cpdEntries.evidenceKey })
    .from(cpdEntries)
    .where(inArray(cpdEntries.submissionId, subIds));
  const agg = new Map<string, { total: number; evidenced: number }>();
  for (const e of entries) {
    const cur = agg.get(e.submissionId) ?? { total: 0, evidenced: 0 };
    cur.total += e.hours;
    if (e.evidenceKey) cur.evidenced += e.hours;
    agg.set(e.submissionId, cur);
  }
  // Latest review decision per submission (one extra query, ordered newest-first).
  const reviewRows = await db
    .select({ submissionId: accreditationReviews.submissionId, decision: accreditationReviews.decision, createdAt: accreditationReviews.createdAt })
    .from(accreditationReviews)
    .where(inArray(accreditationReviews.submissionId, subIds))
    .orderBy(desc(accreditationReviews.createdAt));
  const latestReview = new Map<string, { decision: string; createdAt: Date }>();
  for (const r of reviewRows) if (!latestReview.has(r.submissionId)) latestReview.set(r.submissionId, { decision: r.decision, createdAt: r.createdAt });
  return subs.map((s) => {
    const a = agg.get(s.id) ?? { total: 0, evidenced: 0 };
    const total = sum([a.total]);
    const rev = latestReview.get(s.id);
    return {
      id: s.id,
      year: s.year,
      periodLabel: periodLabel(s.year, s.round),
      status: s.status,
      cpdHours: total,
      cpdMin: CPD_MIN_ANNUAL,
      meetsAnnual: total >= CPD_MIN_ANNUAL,
      evidencedHours: sum([a.evidenced]),
      feePaid: s.feePaid,
      decision: rev?.decision ?? null,
      decisionAt: rev?.createdAt.toISOString().slice(0, 10) ?? null,
    };
  });
}

// ── Registration Officer review ─────────────────────────────────────────────
// The two decisions: there is no reject, so an unapproved renewal stays in the
// queue.
export type ReviewDecision = "approved" | "queried";

/** One renewal awaiting the Registration Officer. A submission is always COMPLETE
 *  (the submit gate guarantees it), so the officer reviews substance — the
 *  disclosures and the CPD — and rubber-stamps the rest. `outstanding` is normally
 *  empty; it lists anything a row reached review without. */
export type ReviewQueueItem = {
  id: string;
  memberId: string;
  memberName: string;
  year: number;
  period: string;
  /** Annual, or the five-year re-accreditation. */
  kind: RenewalKind;
  status: string;
  submittedAt: string | null;
  complete: boolean;
  outstanding: string[];
  insurance: { provider: string | null; expiry: string | null; hasCertificate: boolean };
  clientHours: number;
  cpd: { combined: number; categoryA: number; categoryB: number; activities: number; meets: boolean };
  supervision: { confirmed: number; total: number };
  /** Fitness-to-practise disclosures (the "Yes" answers) — the officer's main read. */
  disclosures: { label: string; detail: string | null }[];
  fee: { paid: boolean; amountPennies: number };
};

/** The Registration Officer's work queue: every submitted renewal
 *  awaiting a decision, oldest first, each summarised for review (the fee
 *  is settled at submission, so it's shown as a status, not a requirement).
 *  Officer/admin only. */
export async function listSubmissionsForReview(actor: Actor): Promise<ReviewQueueItem[]> {
  assertCan(actor, "person.ukcp-file", "read");
  const subs = await db
    .select()
    .from(accreditationSubmissions)
    .where(eq(accreditationSubmissions.status, "submitted"))
    .orderBy(asc(accreditationSubmissions.declarationSignedAt), asc(accreditationSubmissions.updatedAt));
  if (subs.length === 0) return [];
  const subIds = subs.map((s) => s.id);
  const memberIds = [...new Set(subs.map((s) => s.memberId))];

  // Batched, not buildView per row: ~6 queries each is an N+1 that reaches
  // thousands of queries for one page near the renewal deadline. The queue needs
  // only CPD lines and supervision confirmations; everything else is on the
  // submission row, bar the rolling 5-year CPD total, which needs the member's
  // other cycles. Batch all four lookups with inArray.
  const [entries, sup, memberRows, history] = await Promise.all([
    db
      .select({ submissionId: cpdEntries.submissionId, hours: cpdEntries.hours, activityType: cpdEntries.activityType, evidenceKey: cpdEntries.evidenceKey, eventId: cpdEntries.eventId })
      .from(cpdEntries)
      .where(inArray(cpdEntries.submissionId, subIds)),
    db
      .select({ submissionId: supervisionArrangements.submissionId, confirmedAt: supervisionArrangements.confirmedAt })
      .from(supervisionArrangements)
      .where(inArray(supervisionArrangements.submissionId, subIds)),
    db.select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(inArray(members.id, memberIds)),
    // These members' cycles back to the oldest rolling 5-year window in the queue,
    // for the 5-year CPD total (which reaches past the submissions being reviewed).
    // One more batched query, not one per row — the N+1 this function exists to avoid.
    db
      .select({ memberId: accreditationSubmissions.memberId, year: accreditationSubmissions.year, status: accreditationSubmissions.status, type: cpdEntries.activityType, hours: cpdEntries.hours })
      .from(accreditationSubmissions)
      .leftJoin(cpdEntries, eq(cpdEntries.submissionId, accreditationSubmissions.id))
      .where(and(inArray(accreditationSubmissions.memberId, memberIds), gte(accreditationSubmissions.year, Math.min(...subs.map((s) => s.year)) - 4))),
  ]);
  // The summary rows five-year re-accreditations entered by hand, for their
  // five-year totals.
  const fiveYearIds = subs.filter((s) => s.kind === "five_year").map((s) => s.id);
  const entered = fiveYearIds.length ? await db.select().from(reaccreditationSummaryYears).where(inArray(reaccreditationSummaryYears.submissionId, fiveYearIds)) : [];
  const enteredBySub = new Map<string, (typeof entered)[number][]>();
  for (const e of entered) enteredBySub.set(e.submissionId, [...(enteredBySub.get(e.submissionId) ?? []), e]);

  const cpdBySub = new Map<string, { type: number; hours: number; category: "A" | "B"; evidenced: boolean }[]>();
  for (const e of entries) {
    const list = cpdBySub.get(e.submissionId) ?? [];
    list.push({ type: e.activityType, hours: e.hours, category: ACTIVITY.get(e.activityType)?.category ?? "A", evidenced: e.evidenceKey != null || e.eventId != null });
    cpdBySub.set(e.submissionId, list);
  }
  const supBySub = new Map<string, { confirmed: boolean }[]>();
  for (const s of sup) {
    const list = supBySub.get(s.submissionId) ?? [];
    list.push({ confirmed: s.confirmedAt != null });
    supBySub.set(s.submissionId, list);
  }
  const nameById = new Map(memberRows.map((m) => [m.id, nameOf(m)]));
  const historyByMember = new Map<string, (typeof history)[number][]>();
  for (const h of history) historyByMember.set(h.memberId, [...(historyByMember.get(h.memberId) ?? []), h]);

  return subs.map((sub) => {
    const window = (historyByMember.get(sub.memberId) ?? []).filter((h) => h.year >= sub.year - 4 && h.year <= sub.year);
    const cpd = cpdBySub.get(sub.id) ?? [];
    let fiveYear = sum(window.map((h) => h.hours ?? 0));
    let fiveYearCycles = new Set(window.map((h) => h.year)).size;
    // A five-year re-accreditation totals its own five years, as buildView does.
    if (sub.kind === "five_year") {
      const summary = summaryYears(sub.year, sub.round, heldRenewals(window, sub.year), enteredBySub.get(sub.id) ?? []);
      fiveYear = fiveYearTotals(cpd, summary).hours;
      fiveYearCycles = 1 + summary.filter((y) => y.source !== "missing").length;
    }
    const supervision = supBySub.get(sub.id) ?? [];
    const categoryA = sum(cpd.filter((e) => e.category === "A").map((e) => e.hours));
    const categoryB = sum(cpd.filter((e) => e.category === "B").map((e) => e.hours));
    const combined = sum([categoryA, categoryB]);
    const meets = combined >= CPD_MIN_ANNUAL;
    const checklist = submissionChecklist({
      insurance: { provider: sub.insuranceProvider, policyNo: sub.insurancePolicyNo, expiry: sub.insuranceExpiry, evidenceFile: sub.insuranceEvidenceKey ? { name: "", url: "" } : null },
      clientHours: {
        privateClient: sub.privateClientHours,
        institutionalClient: sub.institutionalClientHours,
        privateSupervisionProvided: sub.privateSupervisionProvidedHours,
        privateSupervisionPeer: sub.privateSupervisionPeerHours,
      },
      cpd: cpd.map((e) => ({ hours: e.hours, evidenceFile: e.evidenced ? { name: "", url: "", mime: null } : null, eventSourced: false })),
      cpdTotals: { minAnnual: CPD_MIN_ANNUAL, meetsAnnual: meets, combined, fiveYear, minFiveYear: CPD_MIN_FIVE_YEAR, fiveYearCycles },
      supervision,
      declarationSignedAt: sub.declarationSignedAt?.toISOString() ?? null,
      fee: { amountPennies: sub.feeAmountPennies, paid: sub.feePaid },
    });
    // Completeness = every readiness item met EXCEPT the fee (paid as part of
    // submitting; dormant Stripe means it reads unpaid, which isn't the member's gap).
    const outstanding = checklist.filter((c) => c.key !== "fee" && c.status === "unmet").map((c) => c.detail);
    return {
      id: sub.id,
      memberId: sub.memberId,
      memberName: nameById.get(sub.memberId) ?? "—",
      year: sub.year,
      period: periodLabel(sub.year, sub.round),
      kind: sub.kind,
      status: sub.status,
      submittedAt: sub.declarationSignedAt ? sub.declarationSignedAt.toISOString() : null,
      complete: outstanding.length === 0,
      outstanding,
      insurance: { provider: sub.insuranceProvider, expiry: sub.insuranceExpiry, hasCertificate: sub.insuranceEvidenceKey != null },
      clientHours: sub.privateClientHours + sub.institutionalClientHours,
      cpd: { combined, categoryA, categoryB, activities: cpd.length, meets },
      supervision: { confirmed: supervision.filter((s) => s.confirmed).length, total: supervision.length },
      disclosures: declarationsFor(sub).filter((d) => d.answer === true).map((d) => ({ label: d.label, detail: d.detail })),
      fee: { paid: sub.feePaid, amountPennies: sub.feeAmountPennies },
    };
  });
}

export const OWN_RENEWAL_REFUSED = "You can't approve your own renewal. Another reviewer approves it.";

/** Approve several renewals at once (the queue's bulk action). Each goes through
 *  the same reviewSubmission path (status + audit record + member email). Returns
 *  how many were approved. Officer/admin only. */
export async function approveSubmissions(actor: Actor, ids: string[]): Promise<{ approved: number }> {
  assertCan(actor, "person.ukcp-file", "edit");
  // Refused whole, before any is approved, if it holds the reviewer's own.
  const valid = ids.filter((i) => UUID_RE.test(i));
  if (actor?.id && valid.length > 0) {
    const [own] = await db
      .select({ id: accreditationSubmissions.id })
      .from(accreditationSubmissions)
      .where(and(inArray(accreditationSubmissions.id, valid), eq(accreditationSubmissions.memberId, actor.id)))
      .limit(1);
    if (own) throw new ServiceError("forbidden", OWN_RENEWAL_REFUSED);
  }
  let approved = 0;
  for (const id of ids) {
    if (!UUID_RE.test(id)) continue;
    const r = await reviewSubmission(actor, id, "approved", null);
    if (r) approved += 1;
  }
  return { approved };
}

/**
 * The Registration Officer approves or queries a submission: sets the status,
 * records the decision (audit trail), sends the templated member email and,
 * once SES has taken it, logs it on the member's communications timeline. The
 * UKCP file, edit.
 */
export async function reviewSubmission(actor: Actor, submissionId: string, decision: ReviewDecision, note: string | null): Promise<{ status: ReviewDecision; emailSubject: string; emailed: boolean } | null> {
  assertCan(actor, "person.ukcp-file", "edit");
  // The type holds at compile time; a caller's untyped input is refused here.
  if (!UUID_RE.test(submissionId) || (decision !== "approved" && decision !== "queried")) return null;
  const [sub] = await db
    .select({ id: accreditationSubmissions.id, memberId: accreditationSubmissions.memberId, year: accreditationSubmissions.year, round: accreditationSubmissions.round, status: accreditationSubmissions.status })
    .from(accreditationSubmissions)
    .where(eq(accreditationSubmissions.id, submissionId))
    .limit(1);
  if (!sub) return null;
  // A decision only applies to a renewal the member has actually submitted —
  // never a draft they're still filling in (the queue never surfaces drafts, but
  // the per-member screen can open one; this is the backstop).
  if (sub.status !== "submitted") return null;
  // 🛑 NO SELF-APPROVAL: another reviewer approves it. With only
  // one reviewer, it waits in the queue until there is another.
  if (decision === "approved" && actor?.id === sub.memberId) throw new ServiceError("forbidden", OWN_RENEWAL_REFUSED);
  const [m] = await db.select({ first: members.firstName, email: members.email }).from(members).where(eq(members.id, sub.memberId)).limit(1);
  // Editable copy (system-emails.ts): the standard framing is a per-decision
  // template; the officer's note rides in as {note}. A query with no note falls
  // back to a neutral line so the {note} slot never renders empty.
  const key = decision === "approved" ? "renewal-approved" : "renewal-queried";
  const noteText = note?.trim() || "The Registration Officer will be in touch with the details.";
  const { resolveSystemEmail, sendSystemEmail } = await import("./system-emails.js");
  const vars = { first_name: m?.first ?? "", period: periodLabel(sub.year, sub.round), note: noteText };
  // A query's button opens the renewal it sent back; an approval has none.
  const ctaUrl = renewalUrl(sub.year);
  // Resolve once for the audit trail (written in the txn below, so the review
  // records what the member was told even if delivery later fails); the actual
  // send goes through sendSystemEmail so nothing bypasses the catalogue
  // chokepoint.
  const rendered = await resolveSystemEmail(key, { vars, ctaUrl });
  // The status change and its audit-trail review record are one unit — a
  // partial write would leave the submission in a decided state with no record
  // of who decided it (or vice versa).
  await db.transaction(async (tx) => {
    await tx.update(accreditationSubmissions).set({ status: decision, updatedAt: new Date() }).where(eq(accreditationSubmissions.id, submissionId));
    await tx.insert(accreditationReviews).values({ submissionId, officerId: actor?.id ?? null, decision, note: note?.trim() || null, emailSubject: rendered.subject, emailBody: rendered.email.text });
  });
  // Queried back, it reopens as the kind its year is on the register now.
  if (decision === "queried") await followKindCorrection(sub.memberId);
  // Best-effort delivery, on the member's timeline only once SES has taken it:
  // a row there is an email somebody received.
  const sent = m?.email ? await sendSystemEmail(key, m.email, { vars, ctaUrl }) : null;
  if (sent?.result.ok) {
    await db.insert(memberCommunications).values({ memberId: sub.memberId, channel: "email", kind: "direct", subject: sent.subject, body: sent.text, sentBy: "Registration Officer" });
  }
  return { status: decision, emailSubject: rendered.subject, emailed: sent?.result.ok ?? false };
}

/**
 * The card payments started for a renewal's fee and not finished: each
 * pending `registration_fee` contribution for it. Read by the key's card and
 * closed below before the fee is recorded or re-fees.
 */
export async function startedFeePayments(submissionId: string): Promise<{ id: string; amountPennies: number; createdAt: Date; sessionId: string | null }[]> {
  if (!UUID_RE.test(submissionId)) return [];
  const rows = await db
    .select({ id: contributions.id, amountPennies: contributions.amountPennies, createdAt: contributions.createdAt, metadata: contributions.metadata })
    .from(contributions)
    .where(and(eq(contributions.type, "registration_fee"), eq(contributions.status, "pending"), sql`${contributions.metadata}->>'submissionId' = ${submissionId}`));
  return rows.map((r) => {
    const sessionId = (r.metadata as Record<string, unknown> | null)?.checkoutSessionId;
    return { id: r.id, amountPennies: r.amountPennies, createdAt: r.createdAt, sessionId: typeof sessionId === "string" ? sessionId : null };
  });
}

/** How long a card payment with no Checkout Session on it yet counts as one
 *  still being opened: Stripe is asked for the page before its id is kept. */
export const FEE_SESSION_OPENING_MS = 2 * 60_000;

/**
 * 🛑 ONE RENEWAL'S FEE, ONE CHANGE AT A TIME. Runs `fn` under a lock on each
 * renewal's fee (a Postgres advisory lock, held by a transaction of its own
 * while `fn` works on its own connections), so the member opening a payment
 * page (`startRegistrationFeePayment`) and the office recording the fee or
 * changing it (`payRegistrationFee`, the key's register change) wait for one
 * another. Without it the office could close a payment row in the second
 * before its Checkout Session is kept on it, and the member then pays on a
 * page Harbour no longer knows. A wait past ten seconds is `busy`.
 */
export async function withFeeLock<T>(submissionIds: string[], fn: () => Promise<T>): Promise<T | "busy"> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout = '10s'`);
      for (const id of [...new Set(submissionIds)].sort()) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`ukcp-fee:${id}`}))`);
      return fn();
    });
  } catch (err) {
    if ((err as { code?: string }).code === "55P03") return "busy";
    throw err;
  }
}

/**
 * 🛑 ONE FEE, ONE PAYMENT. Close every card payment started for this fee
 * before the office records it or the fee changes (`closeEarlierCheckout`):
 * one already paid is settled from Stripe's record (`paid`), one Stripe can't
 * answer for stops it (`unknown`), and one closed is marked `failed` with the
 * time it was closed, as nothing was paid on it (`clear`). Kept, not deleted,
 * so a payment that lands on it anyway still has its line, and settles as a
 * second payment if the fee is paid by then (`secondFeePaymentOf`). One with
 * no Session yet, made in the last two minutes, is a page still opening:
 * `unknown`. Run under `withFeeLock`. Without it a member who finishes an
 * open Checkout after the office recorded the fee pays it twice.
 */
export async function closeStartedFeePayments(submissionId: string): Promise<"clear" | "paid" | "unknown"> {
  const { closeEarlierCheckout, isStripeConfigured } = await import("./stripe.js");
  for (const c of await startedFeePayments(submissionId)) {
    if (!c.sessionId && isStripeConfigured() && Date.now() - c.createdAt.getTime() < FEE_SESSION_OPENING_MS) return "unknown";
    const r = await closeEarlierCheckout(c.id);
    if (r !== "clear") return r;
    await db
      .update(contributions)
      .set({ status: "failed", metadata: sql`coalesce(${contributions.metadata}, '{}'::jsonb) || jsonb_build_object('closedAt', ${new Date().toISOString()}::text)` })
      .where(and(eq(contributions.id, c.id), eq(contributions.status, "pending")));
  }
  return "clear";
}

export const FEE_STRIPE_UNKNOWN = "The card payment they started couldn't be closed, so the fee isn't recorded: try again in a minute.";
export const FEE_CARD_UNSETTLED = "They have just paid by card, and Harbour hasn't recorded that payment yet: try again in a minute.";

/**
 * The office records the registration fee as paid by some other means: marks it
 * paid and records a `registration_fee` contribution with `source: "manual"`.
 * The member's own Stripe payment is startRegistrationFeePayment. Under the
 * fee's lock (`withFeeLock`), any card payment they started for it is closed
 * first (`closeStartedFeePayments`); one they finished settles it instead
 * (`byCard`), read back from the renewal, never assumed. The UKCP file, edit.
 */
export async function payRegistrationFee(actor: Actor, submissionId: string): Promise<{ paid: true; byCard?: true } | null> {
  assertCan(actor, "person.ukcp-file", "edit");
  if (!UUID_RE.test(submissionId)) return null;
  const read = async () =>
    (
      await db
        .select({ id: accreditationSubmissions.id, memberId: accreditationSubmissions.memberId, fee: accreditationSubmissions.feeAmountPennies, paid: accreditationSubmissions.feePaid, year: accreditationSubmissions.year, round: accreditationSubmissions.round })
        .from(accreditationSubmissions)
        .where(eq(accreditationSubmissions.id, submissionId))
        .limit(1)
    )[0];
  const first = await read();
  if (!first) return null;
  if (first.paid) return { paid: true };
  const done = await withFeeLock([submissionId], async (): Promise<{ paid: true; byCard?: true } | null> => {
    const sub = await read();
    if (!sub) return null;
    if (sub.paid) return { paid: true };
    const started = await closeStartedFeePayments(submissionId);
    if (started === "unknown") throw new ServiceError("invalid", FEE_STRIPE_UNKNOWN);
    if (started === "paid") {
      if ((await read())?.paid) return { paid: true, byCard: true };
      throw new ServiceError("invalid", FEE_CARD_UNSETTLED);
    }
    // Mark-paid and the contribution record are one unit: the flag must never be
    // set without the money record behind it (or vice versa). Under the
    // renewal's row lock, which settlement takes too (`secondFeePaymentOf`):
    // a card payment that settled meanwhile is the fee, and nothing is recorded.
    return db.transaction(async (tx) => {
      const [now] = await tx.select({ paid: accreditationSubmissions.feePaid }).from(accreditationSubmissions).where(eq(accreditationSubmissions.id, submissionId)).for("update");
      const [card] = await tx
        .select({ id: contributions.id })
        .from(contributions)
        .where(and(eq(contributions.type, "registration_fee"), eq(contributions.status, "succeeded"), eq(contributions.source, "stripe"), sql`${contributions.metadata}->>'submissionId' = ${submissionId}`, sql`(${contributions.metadata}->>'secondPaymentOf') is null`))
        .limit(1);
      if (now?.paid || card) return { paid: true as const, byCard: true as const };
      await tx.update(accreditationSubmissions).set({ feePaid: true, feePaidAt: new Date(), updatedAt: new Date() }).where(eq(accreditationSubmissions.id, submissionId));
      await tx.insert(contributions).values({
        memberId: sub.memberId,
        type: "registration_fee",
        amountPennies: sub.fee,
        status: "succeeded",
        // Office-recorded: the member paid by some other means and staff are recording
        // it. 🛑 No Stripe payment-intent id: a made-up one would put fake references
        // in the ledger the Sales report reads and slip past refundContribution's
        // `!paymentIntentId` guard, so a later refund would call Stripe about a
        // payment it has never heard of. `source` says what actually happened.
        source: "manual",
        metadata: { submissionId, recordedManually: true },
      });
      const { recordAuditIn } = await import("./audit.js");
      await recordAuditIn(tx, { actor, action: "accreditation.fee_recorded", subjectId: sub.memberId, detail: { renewalId: submissionId, period: periodLabel(sub.year, sub.round), amountPennies: sub.fee } });
      return { paid: true as const };
    });
  });
  if (done === "busy") throw new ServiceError("invalid", FEE_STRIPE_UNKNOWN);
  return done;
}

// ── Registration-Officer additions (private notes + member-visible files) ────
// During review the officer can record a PRIVATE note (internal only) or attach
// a SHARED item the member sees read-only — e.g. a certificate the member sent
// by email out-of-band that the officer files against the renewal on their
// behalf. The member can never edit or delete these; only the officer can.

export type AdminItemInput = { visibleToMember: boolean; body: string; file?: { bytes: Uint8Array; mime: string; filename: string } };

/** Add an officer note / shared file to a submission. Returns the refreshed admin
 *  view (all items, including private ones). Officer/admin only. */
export async function addAdminItem(actor: Actor, submissionId: string, input: AdminItemInput): Promise<AccreditationView | null> {
  assertCan(actor, "person.ukcp-file", "edit");
  if (!UUID_RE.test(submissionId)) return null;
  const body = input.body.trim();
  if (!body) return null;
  const [sub] = await db.select({ id: accreditationSubmissions.id }).from(accreditationSubmissions).where(eq(accreditationSubmissions.id, submissionId)).limit(1);
  if (!sub) return null;
  const [item] = await db
    .insert(accreditationAdminItems)
    .values({ submissionId, authorId: actor?.id ?? null, visibleToMember: input.visibleToMember, body: body.slice(0, 5000) })
    .returning({ id: accreditationAdminItems.id });
  if (input.file) {
    const ext = EVIDENCE_EXT[input.file.mime];
    if (ext && input.file.bytes.length > 0 && input.file.bytes.length <= MAX_CPD_EVIDENCE_BYTES) {
      const key = `admin-item/${item!.id}.${ext}`;
      if (await putObject(key, input.file.bytes, input.file.mime)) {
        await db.update(accreditationAdminItems).set({ fileKey: key, fileName: input.file.filename.slice(0, 200), fileMime: input.file.mime }).where(eq(accreditationAdminItems.id, item!.id));
      }
    }
  }
  const [refreshed] = await db.select().from(accreditationSubmissions).where(eq(accreditationSubmissions.id, submissionId)).limit(1);
  const { recordAudit } = await import("./audit.js");
  if (refreshed) await recordAudit({ actor, action: "accreditation.admin_item_added", subjectId: refreshed.memberId, detail: { renewalId: submissionId, itemId: item!.id, shared: input.visibleToMember ? "yes" : "no" } });
  return refreshed ? buildView(refreshed) : null;
}

/** Delete one officer item (and its file). Officer/admin only. */
export async function deleteAdminItem(actor: Actor, itemId: string): Promise<boolean> {
  assertCan(actor, "person.ukcp-file", "edit");
  if (!UUID_RE.test(itemId)) return false;
  const [item] = await db
    .select({ id: accreditationAdminItems.id, fileKey: accreditationAdminItems.fileKey, submissionId: accreditationAdminItems.submissionId, authorId: accreditationAdminItems.authorId, shared: accreditationAdminItems.visibleToMember, createdAt: accreditationAdminItems.createdAt, memberId: accreditationSubmissions.memberId })
    .from(accreditationAdminItems)
    .innerJoin(accreditationSubmissions, eq(accreditationSubmissions.id, accreditationAdminItems.submissionId))
    .where(eq(accreditationAdminItems.id, itemId))
    .limit(1);
  if (!item) return false;
  if (item.fileKey) await deleteObject(item.fileKey, { everywhere: true });
  await db.delete(accreditationAdminItems).where(eq(accreditationAdminItems.id, itemId));
  // Who added it and when, never its words: a deleted note leaves which one it was.
  const { recordAudit } = await import("./audit.js");
  await recordAudit({
    actor,
    action: "accreditation.admin_item_deleted",
    subjectId: item.memberId,
    detail: { renewalId: item.submissionId, itemId, authorId: item.authorId, addedAt: item.createdAt.toISOString(), shared: item.shared ? "yes" : "no", file: item.fileKey ? "yes" : "no" },
  });
  return true;
}

/** File metadata for an officer item's serving route. Gated: the UKCP file (read)
 *  always; the owning member only if the item is shared with them. */
export async function getAdminItemFile(actor: Actor, itemId: string): Promise<{ key: string; mime: string; name: string; memberId: string } | null> {
  if (!actor?.id || !UUID_RE.test(itemId)) return null;
  const [row] = await db
    .select({ key: accreditationAdminItems.fileKey, mime: accreditationAdminItems.fileMime, name: accreditationAdminItems.fileName, visible: accreditationAdminItems.visibleToMember, memberId: accreditationSubmissions.memberId })
    .from(accreditationAdminItems)
    .innerJoin(accreditationSubmissions, eq(accreditationSubmissions.id, accreditationAdminItems.submissionId))
    .where(eq(accreditationAdminItems.id, itemId))
    .limit(1);
  if (!row?.key) return null;
  const isOfficer = can(actor, "person.ukcp-file", "read");
  const isOwnerVisible = isSelf(actor, row.memberId) && row.visible;
  if (!isOfficer && !isOwnerVisible) return null;
  return { key: row.key, mime: row.mime ?? "application/octet-stream", name: row.name ?? "attachment", memberId: row.memberId };
}
