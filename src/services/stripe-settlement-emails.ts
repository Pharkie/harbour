import { and, eq, isNotNull, isNull, or } from "drizzle-orm";

import { db } from "../db/client.js";
import { baseUrl } from "../lib/env.js";
import { members, memberships, membershipTiers } from "../db/schema/index.js";
import { longDate, longDayKey, pounds } from "../lib/format.js";
import { lastDayPaidKey } from "../lib/member-admin.js";

import { type ClaimedOutcome, claimEmail, onceRef, releaseUnconfirmed, sendClaimedEmail } from "./email-claim.js";
import type { PaymentEmailRetry } from "./payment-emails.js";
import type { SystemEmailKey } from "../lib/system-email-templates.js";
import { neverChase, refusedByList, tellStaffMissed } from "./refused-email-notice.js";
import { alreadySent } from "./renewal-reminders.js";

// ── Settlement emails ────────────────────────────────────────────────────────
// The membership emails a settlement sends: the welcome, the renewal receipt,
// the ask to confirm a renewal, and the card update reminder.
//
// One the do-not-email list refuses is told to staff, once per member and
// renewal. `tellStaffMissed` never throws, so the webhook is not retried.
//
// Each logged one is claimed before it is sent (services/email-claim.ts), since
// a payment settles from two places at once. One that did not go, or may not
// have, runs the whole send again from the payment emails' queue, reading the
// person and the payment afresh.

const PAYMENT_HEADLINE = { one: "A payment email couldn’t be sent", many: "Payment emails couldn’t be sent" };
const UNCONFIRMED_HEADLINE = { one: "A payment email is not confirmed as sent", many: "Payment emails are not confirmed as sent" };

/** Claim one of these and send it. */
async function sendClaimed(args: {
  memberId: string;
  kind: string;
  to: string;
  key: SystemEmailKey;
  opts: { vars: Record<string, string>; ctaUrl?: string };
  subject: string;
  refused?: { one: string; many: string };
  kept?: (text: string) => string;
  job: RetryJob;
}): Promise<ClaimedOutcome | "taken"> {
  const claimId = await claimEmail({ memberId: args.memberId, kind: args.kind, subject: args.subject, externalRef: onceRef(args.kind) });
  if (!claimId) return "taken"; // the other settlement path has it
  const { outcome, subject } = await sendClaimedEmail(claimId, args.key, args.to, args.opts, args.kept);
  const missed = [{ memberId: args.memberId, subject, once: args.kind }];
  if (outcome === "refused") await tellStaffMissed("refused", args.refused ?? PAYMENT_HEADLINE, missed);
  if (args.job?.lastAttempt && owed(outcome)) await tellStaffMissed("unconfirmed", UNCONFIRMED_HEADLINE, missed);
  return outcome;
}

/** Whether the email is still owed, so the whole send is to run again. */
const owed = (outcome: ClaimedOutcome | "taken"): boolean => outcome === "unsent" || outcome === "unanswered";

/** The run of the payment emails' queue this is, if it is one. */
type RetryJob = { lastAttempt: boolean } | undefined;

/** A fault outside the send: the payment emails' queue runs it all again, and a
 *  run from there throws so the job is retried. */
async function retryLater(retry: PaymentEmailRetry, job: RetryJob, e: unknown): Promise<void> {
  console.error(`[settlement-emails] ${retry.fn} not sent (${e instanceof Error ? e.message : String(e)})`);
  if (job) throw e;
  try {
    const { enqueuePaymentEmailRetry } = await import("./jobs.js");
    await enqueuePaymentEmailRetry(retry);
  } catch {
    // The queue out of reach must not fail a settlement either.
  }
}

/** Welcome a newly-activated member. Fires once per member (guarded on the logged
 *  communication so a webhook re-delivery can't double-send). Best-effort +
 *  dormant-safe: while email is off it logs nothing and simply no-ops. */
export async function sendMembershipWelcome(memberId: string | null, job?: RetryJob): Promise<void> {
  if (!memberId) return;
  try {
    const [m] = await db.select({ email: members.email, first: members.firstName }).from(members).where(and(eq(members.id, memberId), isNull(members.deletedAt))).limit(1);
    if (!m?.email) return;
    if (job) await releaseUnconfirmed(memberId, onceRef("membership-welcome"));
    if (await alreadySent(memberId, "membership-welcome")) return;
    const { resolveSystemEmail } = await import("./system-emails.js");
    // 🛑 THE FIND A THERAPIST BULLET IS PER TIER: the Student tier is not
    // listed. `welcomeListingLine` asks the same question as the account page
    // and the free-year approval.
    const { welcomeListingLine } = await import("./directory-eligibility.js");
    // A contact who joined online has no password yet, so their button sets one.
    const { accountPathFor, discardPasswordLink, endEarlierLinks } = await import("./password-reset.js");
    const vars = { first_name: m.first, listing: await welcomeListingLine(memberId) };
    const { subject } = await resolveSystemEmail("membership-welcome", { vars });
    // Issued before the claim so its send is the last thing that can fail, and
    // beside any earlier link: those end only once this one is confirmed gone.
    const account = await accountPathFor(memberId, { keepEarlier: true });
    const ctaUrl = `${baseUrl()}${account.path}`;
    let outcome: ClaimedOutcome | "taken" = "taken";
    try {
      outcome = await sendClaimed({
        job,
        memberId,
        kind: "membership-welcome",
        to: m.email,
        key: "membership-welcome",
        opts: { vars, ctaUrl },
        subject,
        refused: { one: "A membership email couldn’t be sent", many: "Membership emails couldn’t be sent" },
        // 🛑 THE KEPT COPY NEVER HOLDS A SET-PASSWORD LINK: the timeline is read
        // by staff, and the link opens the account. It keeps the account's address.
        ...(account.setsPassword ? { kept: (text: string) => text.replaceAll(ctaUrl, `${baseUrl()}/account`) } : {}),
      });
    } finally {
      if (account.setsPassword) {
        if (outcome === "sent") await endEarlierLinks(memberId, account.path);
        // One that may have arrived carries the link, so it stays.
        else if (outcome !== "unanswered") await discardPasswordLink(account.path);
      }
    }
    if (owed(outcome)) throw new Error(`welcome ${outcome}`);
  } catch (e) {
    await retryLater({ fn: "welcome", memberId }, job, e);
  }
}

/** Confirm a renewal charge to the member. Fires once per invoice (guarded on the
 *  logged communication). Best-effort + dormant-safe. */
export async function sendMembershipRenewalReceipt(subscriptionId: string, invoiceId: string | null, currentPeriodEnd: Date | null, amountPaidPennies: number | null, job?: RetryJob): Promise<void> {
  try {
    const [row] = await db
      // `first` for the salutation: every email the Society sends a member by
      // name opens "Dear <first name>,".
      .select({ memberId: memberships.memberId, email: members.email, first: members.firstName, tier: membershipTiers.name })
      .from(memberships)
      .innerJoin(members, eq(members.id, memberships.memberId))
      .leftJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
      .where(and(isNull(members.deletedAt), or(eq(memberships.stripeSubscriptionId, subscriptionId), and(isNull(memberships.stripeSubscriptionId), eq(memberships.failedRenewalSubscriptionId, subscriptionId)))))
      .limit(1);
    if (!row?.memberId || !row.email) return;
    const kind = invoiceId ? `membership-renewed:${invoiceId}` : "membership-renewed";
    if (job) await releaseUnconfirmed(row.memberId, onceRef(kind));
    if (await alreadySent(row.memberId, kind)) return;
    // "Now paid until" the last day paid for (`lastDayPaidKey`), the record's Paid to.
    const date = currentPeriodEnd ? longDayKey(lastDayPaidKey(currentPeriodEnd)) : longDate(new Date());
    const price = amountPaidPennies != null ? pounds(amountPaidPennies) : "";
    const { resolveSystemEmail } = await import("./system-emails.js");
    const opts = { vars: { first_name: row.first, tier: row.tier ?? "Membership", date, price } };
    const { subject } = await resolveSystemEmail("membership-renewed", opts);
    const outcome = await sendClaimed({ job, memberId: row.memberId, kind, to: row.email, key: "membership-renewed", opts, subject });
    if (owed(outcome)) throw new Error(`renewal receipt ${outcome}`);
  } catch (e) {
    await retryLater({ fn: "renewal-receipt", subscriptionId, invoiceId, periodEnd: currentPeriodEnd?.toISOString() ?? null, amountPaidPennies }, job, e);
  }
}

/**
 * "Your renewal needs a quick confirmation": the one email an off-session 3D
 * Secure renewal produces; its button is Stripe's own hosted invoice page.
 *
 * 🛑 ONCE PER INVOICE, LOGGED. The settlement's conditional UPDATE catches
 * Stripe's re-sends; this catches a delivery that wrote the row and died
 * before the send, whose retry re-enters with the row already stamped. Keyed
 * on the invoice, as the renewal receipt is.
 *
 * 🛑 NO URL, NO EMAIL: a button with nowhere to go is worse than silence. The
 * row is still stamped and the audit entry written, so the office can act.
 * `hosted_invoice_url` is null only before finalization, so this is the
 * defensive branch.
 */
export async function sendRenewalConfirmationAsk(memberId: string | null, invoiceId: string | null, hostedInvoiceUrl: string | null, job?: RetryJob): Promise<void> {
  if (!memberId) return;
  try {
    // A retry reads the link afresh: it is gone once the renewal is paid.
    const url = job ? await askedPaymentUrl(memberId, invoiceId) : hostedInvoiceUrl;
    const kind = invoiceId ? `membership-confirm-renewal:${invoiceId}` : "membership-confirm-renewal";
    if (!url) {
      if (job) await neverChase(memberId, kind);
      return;
    }
    const [m] = await db.select({ email: members.email, first: members.firstName }).from(members).where(and(eq(members.id, memberId), isNull(members.deletedAt))).limit(1);
    if (!m?.email) return;
    if (job) await releaseUnconfirmed(memberId, onceRef(kind));
    if (await alreadySent(memberId, kind)) return;
    const { resolveSystemEmail } = await import("./system-emails.js");
    // 🛑 THE CTA GOES TO STRIPE, the one system email that does not point at a
    // Harbour page: authenticating a card is between the member and their bank,
    // Stripe hosts it, and Harbour loads no Stripe.js (docs/stripe-go-live.md).
    const opts = { vars: { first_name: m.first }, ctaUrl: url };
    const { subject } = await resolveSystemEmail("membership-confirm-renewal", opts);
    const outcome = await sendClaimed({ job, memberId, kind, to: m.email, key: "membership-confirm-renewal", opts, subject });
    if (owed(outcome)) throw new Error(`renewal confirmation ${outcome}`);
  } catch (e) {
    await retryLater({ fn: "confirm-renewal", memberId, invoiceId }, job, e);
  }
}

/** Stripe's page for a renewal still waiting to be confirmed, or null. */
async function askedPaymentUrl(memberId: string, invoiceId: string | null): Promise<string | null> {
  const [row] = await db
    .select({ url: memberships.paymentActionUrl })
    .from(memberships)
    .where(and(eq(memberships.memberId, memberId), isNotNull(memberships.paymentActionRequiredAt), ...(invoiceId ? [eq(memberships.paymentActionInvoiceId, invoiceId)] : [])))
    .limit(1);
  return row?.url ?? null;
}

/** Branded "update your card" reminder on a failed renewal. Dormant until SES
 *  is configured (sendEmail no-ops); the failure is still flagged and the
 *  member sees it on the dashboard.
 *
 *  It names no date: Stripe's last retry, which ends the membership through
 *  `cancel_membership`, is on Stripe's schedule, not one Harbour can read. */
export async function sendCardUpdateReminder(memberId: string | null): Promise<void> {
  if (!memberId) return;
  try {
    // The paid-to date does not move while Stripe retries, so it names the
    // renewal that failed.
    const [m] = await db
      .select({ email: members.email, first: members.firstName, paidTo: memberships.currentPeriodEnd })
      .from(members)
      .leftJoin(memberships, and(eq(memberships.memberId, members.id), eq(memberships.status, "active")))
      .where(eq(members.id, memberId))
      .limit(1);
    if (!m?.email) return;
    const { sendSystemEmail } = await import("./system-emails.js");
    const { result, subject } = await sendSystemEmail("payment-failed", m.email, { vars: { first_name: m.first }, ctaUrl: `${baseUrl()}/account` });
    if (refusedByList(result)) await tellStaffMissed("refused", PAYMENT_HEADLINE, [{ memberId, subject, once: `payment-failed:${m.paidTo?.toISOString().slice(0, 10) ?? ""}` }]);
  } catch {
    // Reminder is best-effort.
  }
}

// (The webhook route composes verify → plan → apply itself, so it can map
// signature/shape failures to a terminal 400 and DB failures to a retryable 500.)
