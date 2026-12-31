// Whether a system email can send at all, from the settings it hangs on.
//
// Client-safe and pure: the service reads the facts (services/system-emails.ts
// `systemEmailFacts`), this says what they mean. An email that is not in the
// table sends whenever its flow runs. Add an
// entry here when a setting or add-on gates a whole email, not for a
// per-event or per-member choice.
//
// Beta-wide sending limits (EMAIL_ONLY_TO, SES not yet live) are not a reason
// here: they hold every email alike.

import { fullDate } from "./format.js";
import { UKCP_LIST_ORDER } from "./system-email-templates.js";
import type { UkcpRenewalsMode } from "./ukcp-renewals.js";

/** Where in the admin the reason is switched. */
export type StatusWhere = { label: string; href: string };

/** `testers` is set while the email goes to a named test group only. */
export type SendStatus = { sends: true; testers?: { count: number; where: StatusWhere } } | { sends: false; why: string; where: StatusWhere };

/** What the conditions read. */
export type SystemEmailFacts = {
  /** Some membership tier offers a free first period. */
  freeYearOffered: boolean;
  /** Some member is in a free first year that has not yet ended. */
  freeYearRunning: boolean;
  /** The UKCP renewals switch, and how many testers it names. */
  ukcpRenewals: UkcpRenewalsMode;
  ukcpTesters: number;
};

const TIERS: StatusWhere = { label: "Membership tiers", href: "/admin/membership-tiers" };

const FREE_YEAR_OFF = "Free first year is off on every tier";

/** The application emails: nobody can apply while no tier offers it. */
const needsFreeYearOffer = (f: SystemEmailFacts): SendStatus => (f.freeYearOffered ? { sends: true } : { sends: false, why: FREE_YEAR_OFF, where: TIERS });

/** The reminders go to members already in a free year, so they still send for
 *  one granted before the offer was switched off. */
const needsFreeYearMembers = (f: SystemEmailFacts): SendStatus => (f.freeYearOffered || f.freeYearRunning ? { sends: true } : { sends: false, why: FREE_YEAR_OFF, where: TIERS });

const UKCP_SETTING: StatusWhere = { label: "UKCP renewals", href: "/admin/settings" };

/** The UKCP emails go out only to the testers while the switch says Testers only. */
const needsUkcpRenewals = (f: SystemEmailFacts): SendStatus => (f.ukcpRenewals === "testers" ? { sends: true, testers: { count: f.ukcpTesters, where: UKCP_SETTING } } : { sends: true });

const CONDITIONS: Record<string, (f: SystemEmailFacts) => SendStatus> = {
  "membership-verify-email": needsFreeYearOffer,
  "membership-application-review": needsFreeYearOffer,
  "membership-application-declined": needsFreeYearOffer,
  "membership-first-year-ending": needsFreeYearMembers,
  "membership-first-year-ending-student": needsFreeYearMembers,
  ...Object.fromEntries(UKCP_LIST_ORDER.map((k) => [k, needsUkcpRenewals])),
};

export function systemEmailSendStatus(key: string, facts: SystemEmailFacts): SendStatus {
  return CONDITIONS[key]?.(facts) ?? { sends: true };
}

// ── Trigger: what sets it off ────────────────────────────────────────────────

/** What sets an email off: ONE set of labels with no overlap, each saying it
 *  in words. Shown as plain text, never as a pill: only the status is a pill. */
export type SentBy = "member" | "member-or-staff" | "staff" | "staff-dates" | "schedule" | "renewal-payment" | "problem" | "once";

export const SENT_BY_LABEL: Record<SentBy, string> = {
  member: "Sent on user action",
  "member-or-staff": "Sent on user or staff action",
  staff: "Sent by staff",
  "staff-dates": "Sent on dates staff set",
  schedule: "Sent on a schedule",
  "renewal-payment": "Sent on a renewal payment",
  problem: "Sent when Harbour spots a problem",
  once: "Sent once, at the move to Harbour",
};

/** Every email that is not "sent on user action" alone, by what sets it off.
 *  Read from the code that sends each one (the `sendSystemEmail` callers). */
const SENT_BY: Record<string, SentBy> = {
  // A member's own act, or staff doing the same for them.
  "password-reset": "member-or-staff", // "Forgot your password?", or staff send a sign-in link
  "email-changed": "member-or-staff", // the member confirms, or staff correct the address
  "supervision-confirm": "member-or-staff", // the member or the office asks the supervisor
  "membership-welcome": "member-or-staff", // a paid join, or staff approve a free first year
  "waiting-list-place": "member-or-staff", // a member or staff cancel a place, or an unpaid one lapses
  // Staff do something and the email follows: issue, refund, decide, publish.
  "set-password-link": "staff",
  "address-confirm": "staff",
  "cpd-certificate": "staff",
  "cpd-certificate-link": "staff",
  "membership-autorenewal-off": "staff",
  "membership-application-declined": "staff",
  "payment-refunded": "staff",
  "booking-cancelled": "staff",
  "event-cancelled": "staff",
  "event-speaker-briefing": "staff",
  "proposal-accepted": "staff",
  "proposal-declined": "staff",
  "journal-call-ready": "staff",
  "staff-change-notice": "staff",
  "renewal-approved": "staff",
  "renewal-queried": "staff",
  // Staff set the dates on the issue, the conference or the event.
  "journal-call-for-papers": "staff-dates",
  "journal-call-reminder": "staff-dates",
  "conference-call-for-proposals": "staff-dates",
  "conference-call-reminder": "staff-dates",
  "event-reminder": "staff-dates",
  "event-attend-reminder": "staff-dates",
  "event-feedback": "staff-dates",
  "event-feedback-reminder": "staff-dates",
  "event-feedback-report": "staff-dates",
  // The clock: a daily job finds who is due.
  "member-welcome-reminder": "schedule",
  "membership-card-expiring": "schedule",
  "membership-renewal-advance": "schedule",
  "membership-renewal-due": "schedule",
  "membership-annual-check": "schedule",
  "membership-renewal-advance-student": "schedule",
  "membership-renewal-due-student": "schedule",
  "membership-first-year-ending": "schedule",
  "membership-first-year-ending-student": "schedule",
  "membership-lapsed": "schedule",
  "registration-renewal-due": "schedule",
  "reaccreditation-heads-up": "schedule",
  "reaccreditation-due": "schedule",
  "event-speaker-day-before": "schedule",
  "booking-hold-expired": "schedule",
  // Stripe reports the yearly renewal payment.
  "membership-renewed": "renewal-payment",
  "payment-failed": "renewal-payment",
  "membership-confirm-renewal": "renewal-payment",
  // Harbour's own checks.
  "website-unreachable": "problem",
  "api-key-alert": "problem",
  "payment-held-office": "problem",
  "merge-mandate-office": "problem",
  "member-welcome": "once",
};

export const systemEmailSentBy = (key: string): SentBy => SENT_BY[key] ?? "member";

// ── Who can stop it ──────────────────────────────────────────────────────────

/** The preference a member can turn it off with, or null: a service email they
 *  always get. `category` is the key of their email preferences (lib/email-prefs). */
export type EmailPreference = { category: string; label: string } | null;

// ── What the send log counts ─────────────────────────────────────────────────

/** Sends logged for one email. `held` of `year` went nowhere real (the beta's
 *  sending limit diverted them). Every catalogued email is logged: the send
 *  chokepoint, the campaigns that carry the calls, and the event reminder job. */
export type EmailUsage = { month: number; year: number; held: number; last: string | null };

/** The sending status, one language on the list, the edit screen and the
 *  agent's tool. `never` is an email that can send but has no send counted:
 *  counting starts before launch, so that is never sent. */
export type EmailState = "sending" | "testers" | "off" | "never";

export const EMAIL_STATE_LABEL: Record<EmailState, string> = {
  sending: "Sending",
  testers: "Testers only",
  off: "Not sending",
  never: "Never sent",
};

export const emailState = (status: SendStatus, usage: EmailUsage): EmailState => (!status.sends ? "off" : status.testers ? "testers" : usage.last == null ? "never" : "sending");

/** "Testers only · 1 person": the pill's words while the email goes to testers. */
export const testersLabel = (count: number): string => `${EMAIL_STATE_LABEL.testers} · ${count} ${count === 1 ? "person" : "people"}`;

/** "Sent 6 in the last 30 days", "Sent 2 in the last year", "Last sent Tue 4
 *  Mar 2025", or null: nothing counted, which Never sent already says. */
export function usageLine(u: EmailUsage): string | null {
  if (u.month > 0) return `Sent ${u.month} in the last 30 days`;
  if (u.year > 0) return `Sent ${u.year} in the last year`;
  if (u.last) return `Last sent ${fullDate(new Date(u.last))}`;
  return null;
}

/** The preference a member can turn it off with, as plain text. */
export const optOutLabel = (p: EmailPreference): string | null => (p ? `Opt-out: ${p.label}` : null);
