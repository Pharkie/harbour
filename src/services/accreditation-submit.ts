import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { UUID_RE } from "../lib/ids.js";
import { accreditationSubmissions, contributions, members } from "../db/schema/index.js";
import { type Actor } from "./authz.js";
import { fiveYearBlockers, ukcpFeeItem, type RenewalKind } from "../lib/reaccreditation.js";
import { closeEarlierCheckout, createContributionCheckout, type CheckoutResult } from "./stripe.js";
import { CLIENT_SUPERVISION_HOURS_FLOOR, CPD_MIN_ANNUAL, clientSupervisionHours } from "../lib/cpd.js";
import { isCycleFinished, periodLabel, roundYearEnds, type UkcpRound } from "../lib/registration-cycle.js";
import { type AccreditationView, buildView, type SubmissionRow, sum } from "./accreditation-view.js";
import { loadOwnSubmission, MEMBER_EDITABLE } from "./accreditation-member.js";
import { claimEmail, sendClaimedEmail } from "./email-claim.js";
import { editableEmailDef } from "../lib/system-email-templates.js";
import { tellStaffMissed } from "./refused-email-notice.js";

// Submitting a renewal: the gates, pay first then submit, the receipt and
// the member's fee payment.

/** Best-effort email a submission receipt to the member, logged on their record
 *  once SES has taken it (a row there is an email somebody received). A
 *  five-year re-accreditation has its own receipt. Exported for the
 *  integration test. */
export async function sendSubmissionReceipt(memberId: string, year: number, round: UkcpRound, kind: RenewalKind = "annual"): Promise<void> {
  const [m] = await db.select({ first: members.firstName, email: members.email }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!m?.email) return;
  const vars = { first_name: m.first, period: periodLabel(year, round) };
  const key = kind === "five_year" ? "reaccreditation-received" : "registration-renewal-received";
  const once = `${key}:${year}:${round}`;
  const couldNot = { one: "A registration email couldn’t be sent", many: "Registration emails couldn’t be sent" };
  const unconfirmed = { one: "A registration email is not confirmed as sent", many: "Registration emails are not confirmed as sent" };
  // Until the subject is known, a notice names the email as System emails does.
  let subject = editableEmailDef(key)!.name;
  const missed = (s: string) => ({ memberId, subject: s, once });
  try {
    const { resolveSystemEmail } = await import("./system-emails.js");
    ({ subject } = await resolveSystemEmail(key, { vars }));
    // A ref of its own each time: a round sent back and submitted again is
    // answered again.
    const claimId = await claimEmail({ memberId, kind: key, subject, externalRef: `${once} ${Date.now()}` });
    if (!claimId) return;
    const { outcome } = await sendClaimedEmail(claimId, key, m.email, { vars });
    if (outcome === "refused") await tellStaffMissed("refused", couldNot, [missed(subject)]);
    if (outcome === "unanswered" || outcome === "unsent") await tellStaffMissed("unconfirmed", unconfirmed, [missed(subject)]);
  } catch (e) {
    // The submission stands; staff are told the receipt may not have gone.
    console.error(`[accreditation] receipt not sent (${e instanceof Error ? e.message : String(e)})`);
    await tellStaffMissed("unconfirmed", unconfirmed, [missed(subject)]);
  }
}

/**
 * What stops a renewal being submitted, one line each: the name of what is
 * incomplete, and its minimum where it has one, under "The following are
 * incomplete:", in the order of the form's steps. The step itself says the
 * rest.
 *
 * A submission must be COMPLETE: these mirror the readiness checklist (bar the
 * fee, paid before it is submitted, and the Society's 160 hours and UKCP's 250 CPD
 * hours over five years, which flag for the officer instead of blocking), so a
 * submitted renewal is always a complete one for the Registration Officer to
 * review, never a half-finished form. The client wizard enforces the same set;
 * `submitOwnAccreditation` is the authoritative server gate, and the page lists
 * these again after a refused submit, from the view rather than from its own
 * address (a page that prints its query string prints anybody's text).
 */
export function submitBlockers(
  view: Pick<AccreditationView, "insurance" | "clientHours" | "cpd" | "cpdTotals" | "declarations" | "supervision"> & Partial<Pick<AccreditationView, "kind" | "fiveYear">>,
): string[] {
  const fiveYear = view.kind === "five_year" ? view.fiveYear : null;
  const missing: string[] = [];
  if (!view.insurance.provider?.trim() || !view.insurance.policyNo?.trim() || !view.insurance.expiry)
    missing.push("Insurance details");
  if (!view.insurance.evidenceFile)
    missing.push("Insurance certificate");
  // UKCP's floor. A year under it cannot be submitted; the Hours step sends the
  // member to the Registration Officer (docs/cpd-requirements.md §2).
  const hours = clientSupervisionHours(view.clientHours);
  if (hours < CLIENT_SUPERVISION_HOURS_FLOOR)
    missing.push(`Client and supervision hours (at least ${CLIENT_SUPERVISION_HOURS_FLOOR})`);
  if (view.cpdTotals.combined < CPD_MIN_ANNUAL)
    missing.push(`CPD hours (at least ${CPD_MIN_ANNUAL})`);
  // A five-year re-accreditation needs every line evidenced (below), which
  // implies this once the year has its hours.
  if (!fiveYear && sum(view.cpd.filter((e) => e.evidenceFile || e.eventSourced).map((e) => e.hours)) < CPD_MIN_ANNUAL)
    missing.push(`CPD evidence (at least ${CPD_MIN_ANNUAL} hours)`);
  // Every fitness-to-practise declaration must be actively answered yes/no.
  if (view.declarations.some((d) => d.answer === null))
    missing.push("Fitness-to-practise declarations");
  // Supervision is confirmed before submitting — the member chases each supervisor
  // (an email reply to the request, or an uploaded written confirmation).
  if (view.supervision.length === 0 || view.supervision.some((s) => !s.confirmed))
    missing.push("Supervisor confirmation");
  if (fiveYear)
    missing.push(
      ...fiveYearBlockers({
        cpd: view.cpd,
        insuranceCoversOnline: fiveYear.insuranceCoversOnline,
        reflection: fiveYear.reflection,
        summary: fiveYear.summary,
        clientHours: view.clientHours,
        supervision: view.supervision,
      }),
    );
  const step = (line: string) => BLOCKERS_IN_STEP_ORDER.findIndex((name) => line.startsWith(name));
  return missing.sort((a, b) => step(a) - step(b));
}

/** Each line `submitBlockers` can give, by the start of its words, in the
 *  order of the form's steps: Declarations, Insurance, Hours, Supervision,
 *  CPD, Five years of CPD, Personal reflection. */
const BLOCKERS_IN_STEP_ORDER = [
  "Fitness-to-practise declarations",
  "Insurance details",
  "Insurance certificate",
  "Insurance cover for online work",
  "Client and supervision hours",
  "Supervisor confirmation",
  "CPD hours",
  "CPD evidence",
  "Five years of CPD",
  "Personal reflection",
] as const;

export type SubmitResult =
  | { ok: true; status: "submitted" }
  // The fee is owed: Stripe Checkout is open at `url`, and the renewal is
  // submitted only once the payment settles (`submitPaidAccreditation`).
  | { ok: true; status: "checkout"; url: string }
  // An earlier Checkout for this fee was paid meanwhile, so no second one
  // opens; its settlement is what submits the renewal.
  | { ok: true; status: "paid" }
  | { ok: false; missing: string[] }
  // NOT the same refusal as an incomplete form: a cycle that has not ended has
  // nothing missing, so there is nothing to complete; they wait.
  | { ok: false; notFinished: true; endsOn: string }
  // Stripe would not open a Checkout Session. Nothing was submitted or taken.
  | { ok: false; paymentUnavailable: true };

/** Whether the member still has the fee to pay before this renewal is
 *  submitted: unpaid, and more than nothing. A fee set to £0 in Settings is
 *  never owed, so its renewal submits without a payment. */
export function feeOwed(fee: { paid: boolean; amountPennies: number }): boolean {
  return !fee.paid && fee.amountPennies > 0;
}

/** Why this renewal cannot be submitted now, or null when it can: the cycle
 *  has not ended, or the form is incomplete (`submitBlockers`). The one gate
 *  for the member's press and for the payment that submits it. */
async function submitRefusal(sub: SubmissionRow): Promise<Extract<SubmitResult, { ok: false; missing: string[] } | { ok: false; notFinished: true }> | null> {
  // A year you're still living in can be prepared but not submitted until it
  // ends (like a tax return), on its own round's dates. Late submission of a
  // finished year is fine.
  if (!isCycleFinished(sub.year, sub.round)) return { ok: false, notFinished: true, endsOn: roundYearEnds(sub.year, sub.round) };
  const missing = submitBlockers(await buildView(sub));
  return missing.length ? { ok: false, missing } : null;
}

/**
 * Move an editable renewal to `submitted`, stamp the declaration signature,
 * and send the member the receipt. True when this call submitted it.
 *
 * 🛑 THE CONDITIONAL UPDATE IS THE ONCE-ONLY GATE. A paid renewal is submitted
 * from two places at once (the success page's claim and the webhook, and
 * Stripe redelivers), so only the call whose UPDATE moved the row sends the
 * receipt; the other finds it submitted and stops.
 */
async function submitNow(sub: SubmissionRow): Promise<boolean> {
  const moved = await db
    .update(accreditationSubmissions)
    .set({ status: "submitted", declarationSignedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(accreditationSubmissions.id, sub.id), inArray(accreditationSubmissions.status, ["draft", "queried"])))
    .returning({ id: accreditationSubmissions.id });
  if (!moved[0]) return false;
  await sendSubmissionReceipt(sub.memberId, sub.year, sub.round, sub.kind);
  return true;
}

/**
 * The member's press on the review step: "Pay the £55 fee" (£70 on a
 * five-year), or "Submit for review" once nothing is owed.
 *
 * PAY FIRST, THEN SUBMIT. Once the cycle has ended and the form is complete,
 * a renewal with its fee owed opens Stripe Checkout and stays a draft: only
 * the payment settling submits it (`submitPaidAccreditation`), so a cancelled
 * or failed payment leaves the draft as it was. One with nothing owed (paid
 * already, recorded by the office, or a £0 fee) is signed and submitted now.
 * Submitting locks member edits until any officer query.
 */
export async function submitOwnAccreditation(
  actor: Actor,
  submissionId: string,
  urls: { successUrl: string; cancelUrl: string },
): Promise<SubmitResult | null> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub || !MEMBER_EDITABLE.includes(sub.status)) return null;
  const refused = await submitRefusal(sub);
  if (refused) return refused;
  if (feeOwed({ paid: sub.feePaid, amountPennies: sub.feeAmountPennies })) {
    const pay = await startRegistrationFeePayment(actor, sub.id, urls);
    if (pay.ok) return { ok: true, status: "checkout", url: pay.url };
    return pay.reason === "already_paid" ? { ok: true, status: "paid" } : { ok: false, paymentUnavailable: true };
  }
  await submitNow(sub);
  return { ok: true, status: "submitted" };
}

/**
 * Submit a renewal whose fee has just been paid: called by the settlement of
 * its `registration_fee` payment (services/stripe.ts), from the webhook or the
 * success page, whichever runs first. True when this call submitted it.
 *
 * The gates run again, because the form stays editable while Checkout is open:
 * a renewal made incomplete in the meantime keeps its paid fee and stays a
 * draft, and the member submits it once it is complete. One that is not
 * editable (submitted before its fee was paid, or decided) is left as it is.
 */
export async function submitPaidAccreditation(submissionId: string): Promise<boolean> {
  if (!UUID_RE.test(submissionId)) return false;
  const [sub] = await db.select().from(accreditationSubmissions).where(eq(accreditationSubmissions.id, submissionId)).limit(1);
  if (!sub?.feePaid || !MEMBER_EDITABLE.includes(sub.status)) return false;
  if (await submitRefusal(sub)) return false;
  return submitNow(sub);
}

/**
 * Member-facing registration-fee payment: reuse (or create) a pending
 * `registration_fee` contribution for this submission and hand back a Stripe
 * Checkout URL. The settlement (stripe.ts applySettlement) marks the
 * submission's fee paid and submits a draft (`submitPaidAccreditation`); the
 * Pay button on a renewal submitted before its fee was paid lands here too.
 * Ownership-gated.
 */
export async function startRegistrationFeePayment(
  actor: Actor,
  submissionId: string,
  opts: { successUrl: string; cancelUrl: string },
): Promise<CheckoutResult | { ok: false; reason: "not_found" | "already_paid" }> {
  const sub = await loadOwnSubmission(actor, submissionId);
  if (!sub) return { ok: false, reason: "not_found" };
  if (sub.feePaid) return { ok: false, reason: "already_paid" };

  // 🛑 UNDER THE FEE'S LOCK, from finding the payment row to keeping the
  // Checkout Session on it (`withFeeLock`): the office recording the fee
  // waits until the page is open and can be closed, and a press after it
  // finds the fee paid.
  const { withFeeLock } = await import("./accreditation-officer.js");
  const r = await withFeeLock([sub.id], () => openFeePayment(sub.id, opts));
  return r === "busy" ? { ok: false, reason: "stripe_error" } : r;
}

async function openFeePayment(
  submissionId: string,
  opts: { successUrl: string; cancelUrl: string },
): Promise<CheckoutResult | { ok: false; reason: "not_found" | "already_paid" }> {
  const [sub] = await db.select().from(accreditationSubmissions).where(eq(accreditationSubmissions.id, submissionId)).limit(1);
  if (!sub) return { ok: false, reason: "not_found" };
  if (sub.feePaid) return { ok: false, reason: "already_paid" };

  // Reuse an existing pending fee contribution for this submission, else create one.
  const pending = await db
    .select({ id: contributions.id, metadata: contributions.metadata, amountPennies: contributions.amountPennies })
    .from(contributions)
    .where(and(eq(contributions.memberId, sub.memberId), eq(contributions.type, "registration_fee"), eq(contributions.status, "pending")));
  const reused = pending.find((c) => (c.metadata as Record<string, unknown> | null)?.submissionId === sub.id);
  let contributionId = reused?.id;
  // 🛑 ONE FEE, ONE STRIPE PAGE. A member who left Checkout open in another tab
  // and presses Pay again would otherwise have two pages for one fee, and could
  // pay both. The earlier one is closed first; if it was paid meanwhile, that
  // payment is settled (which submits the renewal) and no second page opens.
  if (reused) {
    const earlier = await closeEarlierCheckout(reused.id);
    if (earlier === "paid") return { ok: false, reason: "already_paid" };
    if (earlier === "unknown") return { ok: false, reason: "stripe_error" };
  }
  // The fee follows the kind while unpaid, so a payment started before a
  // correction charges what is owed now.
  if (reused && reused.amountPennies !== sub.feeAmountPennies) await db.update(contributions).set({ amountPennies: sub.feeAmountPennies }).where(eq(contributions.id, reused.id));
  if (!contributionId) {
    const [row] = await db
      .insert(contributions)
      .values({ memberId: sub.memberId, type: "registration_fee", amountPennies: sub.feeAmountPennies, status: "pending", metadata: { submissionId: sub.id } })
      .returning({ id: contributions.id });
    contributionId = row!.id;
  }
  const [m] = await db.select({ email: members.email }).from(members).where(eq(members.id, sub.memberId)).limit(1);
  return createContributionCheckout(contributionId, {
    successUrl: opts.successUrl,
    cancelUrl: opts.cancelUrl,
    customerEmail: m?.email ?? null,
    productName: ukcpFeeItem(sub.kind, sub.year, sub.round),
  });
}
