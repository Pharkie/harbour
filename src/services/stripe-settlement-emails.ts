import { and, eq, isNull, or } from "drizzle-orm";

import { db } from "../db/client.js";
import { baseUrl } from "../lib/env.js";
import { members, memberships, membershipTiers } from "../db/schema/index.js";
import { longDate, longDayKey, pounds } from "../lib/format.js";
import { lastDayPaidKey } from "../lib/member-admin.js";

import { type SendResult, surelyNotSent } from "./email.js";
import { claimEmail, onceRef, settleClaim } from "./email-claim.js";
import { refusedByList, tellStaffMissed } from "./refused-email-notice.js";
import { alreadySent } from "./renewal-reminders.js";

// ── Settlement emails ────────────────────────────────────────────────────────
// The membership emails a settlement sends: the welcome, the renewal receipt,
// the ask to confirm a renewal, and the card update reminder.
//
// One the do-not-email list refuses, or one not confirmed as sent, is told to
// staff, once per member and renewal. `tellStaffMissed` never throws, so the
// webhook is not retried.
//
// Each logged one is claimed before it is sent (services/email-claim.ts): a
// payment settles from two places at once, and one SES did not answer for may
// have arrived.

const PAYMENT_HEADLINE = { one: "A payment email couldn’t be sent", many: "Payment emails couldn’t be sent" };
const UNCONFIRMED_HEADLINE = { one: "A payment email is not confirmed as sent", many: "Payment emails are not confirmed as sent" };

/** Send one claimed email and close its claim. */
async function sendClaimed(
  claim: { memberId: string; kind: string; subject: string },
  send: () => Promise<{ result: SendResult; body: string }>,
  refused: { one: string; many: string } = PAYMENT_HEADLINE,
): Promise<SendResult | null> {
  const id = await claimEmail({ ...claim, externalRef: onceRef(claim.kind) });
  if (!id) return null; // the other settlement path has it
  const { result, body } = await send();
  const missed = [{ memberId: claim.memberId, subject: claim.subject, once: claim.kind }];
  if ((await settleClaim(id, result, body)) === "unconfirmed") await tellStaffMissed("unconfirmed", UNCONFIRMED_HEADLINE, missed);
  else if (refusedByList(result)) await tellStaffMissed("refused", refused, missed);
  return result;
}

/** Welcome a newly-activated member. Fires once per member (guarded on the logged
 *  communication so a webhook re-delivery can't double-send). Best-effort +
 *  dormant-safe: while email is off it logs nothing and simply no-ops. */
export async function sendMembershipWelcome(memberId: string | null): Promise<void> {
  if (!memberId) return;
  try {
    if (await alreadySent(memberId, "membership-welcome")) return;
    const [m] = await db.select({ email: members.email, first: members.firstName }).from(members).where(eq(members.id, memberId)).limit(1);
    if (!m?.email) return;
    const { resolveSystemEmail, sendSystemEmail } = await import("./system-emails.js");
    // 🛑 THE FIND A THERAPIST BULLET IS PER TIER: the Student tier is not
    // listed. `welcomeListingLine` asks the same question as the account page
    // and the free-year approval.
    const { welcomeListingLine } = await import("./directory-eligibility.js");
    // A contact who joined online has no password yet, so their button sets one.
    const { accountPathFor } = await import("./password-reset.js");
    const account = await accountPathFor(memberId);
    const ctaUrl = `${baseUrl()}${account.path}`;
    const opts = { vars: { first_name: m.first, listing: await welcomeListingLine(memberId) }, ctaUrl };
    const { subject, email } = await resolveSystemEmail("membership-welcome", opts);
    const result = await sendClaimed(
      { memberId, kind: "membership-welcome", subject },
      async () => {
        const sent = await sendSystemEmail("membership-welcome", m.email, opts);
        // 🛑 THE KEPT COPY NEVER HOLDS A SET-PASSWORD LINK: the timeline is read
        // by staff, and the link opens the account. It keeps the account's address.
        return { result: sent.result, body: account.setsPassword ? sent.text.replaceAll(ctaUrl, `${baseUrl()}/account`) : sent.text };
      },
      { one: "A membership email couldn’t be sent", many: "Membership emails couldn’t be sent" },
    );
    // No link issued for an email that never left, or that the other path sent.
    if (account.setsPassword && (!result || surelyNotSent(result))) {
      const { discardPasswordLink } = await import("./password-reset.js");
      await discardPasswordLink(account.path);
    }
  } catch {
    // Welcome is best-effort; never fail the webhook over it.
  }
}

/** Confirm a renewal charge to the member. Fires once per invoice (guarded on the
 *  logged communication). Best-effort + dormant-safe. */
export async function sendMembershipRenewalReceipt(subscriptionId: string, invoiceId: string | null, currentPeriodEnd: Date | null, amountPaidPennies: number | null): Promise<void> {
  try {
    const [row] = await db
      // `first` for the salutation: every email the Society sends a member by
      // name opens "Dear <first name>,".
      .select({ memberId: memberships.memberId, email: members.email, first: members.firstName, tier: membershipTiers.name })
      .from(memberships)
      .innerJoin(members, eq(members.id, memberships.memberId))
      .leftJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
      .where(or(eq(memberships.stripeSubscriptionId, subscriptionId), and(isNull(memberships.stripeSubscriptionId), eq(memberships.failedRenewalSubscriptionId, subscriptionId))))
      .limit(1);
    if (!row?.memberId || !row.email) return;
    const kind = invoiceId ? `membership-renewed:${invoiceId}` : "membership-renewed";
    if (await alreadySent(row.memberId, kind)) return;
    // "Now paid until" the last day paid for (`lastDayPaidKey`), the record's Paid to.
    const date = currentPeriodEnd ? longDayKey(lastDayPaidKey(currentPeriodEnd)) : longDate(new Date());
    const price = amountPaidPennies != null ? pounds(amountPaidPennies) : "";
    const { resolveSystemEmail, sendSystemEmail } = await import("./system-emails.js");
    const opts = { vars: { first_name: row.first, tier: row.tier ?? "Membership", date, price } };
    const { subject } = await resolveSystemEmail("membership-renewed", opts);
    await sendClaimed({ memberId: row.memberId, kind, subject }, async () => {
      const sent = await sendSystemEmail("membership-renewed", row.email, opts);
      return { result: sent.result, body: sent.text };
    });
  } catch {
    // Receipt is best-effort; never fail the webhook over it.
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
export async function sendRenewalConfirmationAsk(memberId: string | null, invoiceId: string | null, hostedInvoiceUrl: string | null): Promise<void> {
  if (!memberId || !hostedInvoiceUrl) return;
  try {
    const kind = invoiceId ? `membership-confirm-renewal:${invoiceId}` : "membership-confirm-renewal";
    if (await alreadySent(memberId, kind)) return;
    const [m] = await db.select({ email: members.email, first: members.firstName }).from(members).where(eq(members.id, memberId)).limit(1);
    if (!m?.email) return;
    const { resolveSystemEmail, sendSystemEmail } = await import("./system-emails.js");
    // 🛑 THE CTA GOES TO STRIPE, the one system email that does not point at a
    // Harbour page: authenticating a card is between the member and their bank,
    // Stripe hosts it, and Harbour loads no Stripe.js (docs/stripe-go-live.md).
    const opts = { vars: { first_name: m.first }, ctaUrl: hostedInvoiceUrl };
    const { subject } = await resolveSystemEmail("membership-confirm-renewal", opts);
    await sendClaimed({ memberId, kind, subject }, async () => {
      const sent = await sendSystemEmail("membership-confirm-renewal", m.email, opts);
      return { result: sent.result, body: sent.text };
    });
  } catch {
    // Best-effort, like every other send here: the flag is written and the
    // office has the audit entry, so a mail fault never fails the webhook.
  }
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
