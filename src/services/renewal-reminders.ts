import { and, eq, gt, gte, inArray, isNotNull, isNull, lte, notInArray, or } from "drizzle-orm";

import { db } from "../db/client.js";
import { accreditationSubmissions, memberCommunications, members, memberships, membershipTiers } from "../db/schema/index.js";
import { renewalTierId } from "./pending-tier-columns.js";
import { isDiverting, onlyToStampAddresses, reachedMember, STAFF_ONLY_STAMP } from "../lib/email-only-to.js";
import { baseUrl } from "../lib/env.js";
import { cardExpiryLabel, cardLabel, dayMonthKey, longDate, pounds } from "../lib/format.js";
import { deriveStatus } from "../lib/member-status.js";
import { awaitsCard } from "../lib/membership-renewal.js";
import { tierIsBillable } from "../lib/membership-tiers.js";
import { renewalKindFor } from "../lib/reaccreditation.js";
import { currentRegistrationYear, isFiveYearYear, RENEWAL_IN_STATUSES, roundDeadline, UKCP_ROUNDS, type UkcpRound } from "../lib/registration-cycle.js";
import { toCycleKey } from "../lib/renewal-cycle.js";
import {
  ANNUAL_CHECK_OFFSETS,
  annualCheckReminderKind,
  CARD_EXPIRY_OFFSETS,
  cardExpiryMs,
  cardExpiryReminderKind,
  dueOffset,
  isFirstYearEnding,
  MEMBERSHIP_AUTO_OFFSETS,
  MEMBERSHIP_INTRO_OFFSETS,
  MEMBERSHIP_MANUAL_OFFSETS,
  membershipCadence,
  membershipCadenceOffsets,
  type MembershipCadence,
  membershipReminderKind,
  needsStudentCheck,
  REACCREDITATION_HEADS_UP_DAYS,
  reaccreditationHeadsUpCloseMs,
  reaccreditationHeadsUpKind,
  registrationDeadlineMs,
  registrationReminderKind,
  REGISTRATION_OFFSETS,
} from "../lib/renewal-reminders.js";
import type { SystemEmailKey } from "../lib/system-email-templates.js";
import { WELCOME_REMINDER_KINDS, WELCOME_REMINDER_TRANSIENT_STOP, WELCOME_UNCONFIRMED } from "../lib/welcome-reminders.js";
import { isCycleFinished, periodLabel, submittableRegistrationYear } from "./accreditation.js";
import { isEmailConfigured } from "./email.js";
import { claimEmail, onceRef, settleClaim } from "./email-claim.js";
import { hasConfirmedThisCycle, renewalCycleEnd } from "./member-wizard.js";
import { resolveSystemEmail, sendSystemEmail } from "./system-emails.js";
import { type MissedEmail, refusedByList, tellStaffMissed } from "./refused-email-notice.js";
import { isStaffMember } from "./staff-roles.js";
import { canSeeUkcpRenewals, ukcpRenewalViewers } from "./settings.js";
import { welcomeGate } from "./welcome-gate.js";

// Proactive membership-lifecycle emails, all on one daily cron: the two things a
// member renews (the subscription, `memberships.currentPeriodEnd`, and the
// annual UKCP registration), the saved card that pays for the first, and the
// annual round for a membership nobody bills. Design: docs/renewal-reminders.md.
//
// 🛑 Two shapes (`REMINDER_DATING` below). Membership, card expiry and the
// annual check are dated off each member's own row, so a day's list is a
// trickle; nothing caps it, and tests/integration/reminders-year.integration.test.ts
// holds every morning of a simulated year to those dates. The UKCP registration
// reminder is dated off the deadline every registrant in a round shares (30 June
// or 31 October), so the first run of each window reaches the whole of that
// round's register by design.
//
// These are TRANSACTIONAL (a member's own status), so they ignore marketing
// consent, like the failed-payment reminder. member_communications is both the
// audit trail and the once-only key (a matching `kind` row = already sent). The
// daily cron (services/jobs.ts) self-gates on email being live, so nothing
// sends, and no log rows accumulate, until the SES keys land.

const BASE = baseUrl();
// Every cadence, so the horizon covers the loosest of them. The free-year list
// starts 60 days out, twice any other; left out of this max, the query would
// never select those memberships and nothing would fail.
const MEMBERSHIP_MAX_OFFSET = Math.max(...MEMBERSHIP_AUTO_OFFSETS, ...MEMBERSHIP_MANUAL_OFFSETS, ...MEMBERSHIP_INTRO_OFFSETS);

// ── Membership renewal ───────────────────────────────────────────────────────

type MembershipReminder = {
  memberId: string;
  email: string;
  firstName: string;
  /** 🛑 DERIVED, NOT `memberships.renewal_type` — see the block in the collector.
   *  It is what will actually collect this renewal, so an `auto` membership with
   *  no subscription reads `manual` here and gets the cadence and the wording of
   *  a member who has to act. The stored column is unchanged. */
  renewalType: "auto" | "manual";
  offset: number;
  kind: string;
  currentPeriodEnd: Date;
  tierName: string;
  tierSlug: string;
  /** When they last answered the student "still in training?" question, if ever. */
  studentCheckAnsweredAt: Date | null;
  /** Whether this member's TIER asks the question at all, so any training tier
   *  is asked. */
  asksStillTraining: boolean;
  /** The cadence this reminder was scheduled on (`membershipCadence`), so
   *  `membershipReminderMail` sends the email that cadence is for. */
  cadence: MembershipCadence;
  pricePennies: number;
  currency: string;
  cardLast4: string | null;
};

/** One membership as a change would leave it: the reminders it would then be
 *  due, asked of the collectors below for a key's `set_membership_dates`
 *  (services/agent-soon-email.ts). */
export type MembershipAsIf = { membershipId: string; status: string; currentPeriodEnd: Date | null };

/** Active memberships whose renewal falls in a reminder window and haven't yet
 *  been reminded for that window. Pure read — no send. `asIf`: that one
 *  membership only, as a change would leave it. */
export async function collectDueMembershipReminders(now: Date = new Date(), asIf?: MembershipAsIf): Promise<MembershipReminder[]> {
  const horizon = new Date(now.getTime() + MEMBERSHIP_MAX_OFFSET * 86_400_000);
  const found = await db
    .select({
      memberId: members.id,
      email: members.email,
      firstName: members.firstName,
      renewalType: memberships.renewalType,
      // 🛑 The three columns `awaitsCard` needs. `status` and `billingInterval` are
      // read rather than assumed from the WHERE clause, because the predicate is
      // shared and a hard-coded "Active" would be a second copy of `deriveStatus`.
      status: memberships.status,
      stripeSubscriptionId: memberships.stripeSubscriptionId,
      billingInterval: membershipTiers.billingInterval,
      currentPeriodEnd: memberships.currentPeriodEnd,
      cancelAt: memberships.cancelAt,
      paymentFailedAt: memberships.paymentFailedAt,
      paymentActionRequiredAt: memberships.paymentActionRequiredAt,
      tierName: membershipTiers.name,
      tierSlug: membershipTiers.slug,
      studentCheckAnsweredAt: memberships.studentCheckAnsweredAt,
      asksStillTraining: membershipTiers.asksStillTraining,
      introductoryUntil: memberships.introductoryUntil,
      pricePennies: membershipTiers.pricePennies,
      currency: membershipTiers.currency,
      cardLast4: memberships.cardLast4,
    })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    // 🛑 THE TIER THE RENEWAL IS BILLED ON: a staff move off a student tier
    // waiting for this date names the new tier and its price, and, decided
    // already, does not ask the still-training question (pending-tier-move.ts).
    .innerJoin(membershipTiers, eq(membershipTiers.id, renewalTierId))
    .where(
      asIf
        ? eq(memberships.id, asIf.membershipId)
        : and(eq(memberships.status, "active"), isNotNull(memberships.currentPeriodEnd), gt(memberships.currentPeriodEnd, now), lte(memberships.currentPeriodEnd, horizon)),
    );
  const rows = asIf
    ? found
        .map((r) => ({ ...r, status: asIf.status as typeof r.status, currentPeriodEnd: asIf.currentPeriodEnd }))
        .filter((r) => r.status === "active" && r.currentPeriodEnd && r.currentPeriodEnd > now && r.currentPeriodEnd <= horizon)
    : found;

  // 🛑 Not before the cut-over welcome (services/welcome-gate.ts). The windows
  // are ranges, so the first run after it reminds them.
  const gate = await welcomeGate(rows.map((r) => r.memberId));
  const due: MembershipReminder[] = [];
  for (const r of rows) {
    if (gate.awaiting(r.memberId)) continue;
    const end = r.currentPeriodEnd!;
    // A member cancelling at period end has chosen to leave: don't nudge them to
    // renew.
    if (r.cancelAt) continue;
    // 🛑 A TIER THAT BILLS NOTHING HAS NOTHING TO RENEW, whatever date its row
    // carries: a card payer moved onto Life keeps the paid date they had. The
    // annual check (`collectDueAnnualChecks`) is that member's email; this
    // one would tell them a renewal of £0.00 is due.
    const billable = tierIsBillable({ billingInterval: r.billingInterval, pricePennies: r.pricePennies });
    if (!billable) continue;

    const firstYear = isFirstYearEnding({ introductoryUntil: r.introductoryUntil, currentPeriodEnd: end });

    // 🛑 An `auto` membership with nothing charging it is on the MANUAL cadence.
    // What will collect decides, not the column (`awaitsCard`): most imported
    // memberships are `auto` with no subscription and no card, and the auto
    // template's "renews automatically … using your saved card" would name a card
    // they do not have. A member who has to act gets the cadence built for acting
    // (`MEMBERSHIP_MANUAL_OFFSETS`) and the template that asks.
    //
    // 🛑 The predicate is imported, not restated: `lib/membership-renewal.ts` is
    // where the account card, welcome step 2b and the cut-over's `showsPayment` ask
    // it, and a restated copy is how the emails and the buttons come to disagree.
    // `inIntroductoryYear` is `firstYear`: inside this query `current_period_end` is
    // in the future, so `currentPeriodEnd <= introductoryUntil` already implies
    // `introductoryUntil > now`.
    //
    // The free year is decided separately below, by `membershipCadence`, on the
    // same fact: the subscription. A free year nothing charges is excluded from
    // `awaitsCard` (`freeYearAwaitsCard` is their ask) and has its own cadence.
    const nothingWillCollect = awaitsCard({
      status: deriveStatus(r.status, { currentPeriodEnd: end, cancelAt: r.cancelAt }, now),
      billable,
      inIntroductoryYear: firstYear,
      hasCard: r.cardLast4 != null,
      hasSubscription: r.stripeSubscriptionId != null,
      cancelAt: r.cancelAt,
      currentPeriodEnd: end,
    });
    // The type every line below reads: what will collect, not what the column
    // intends. It is `manual` for a member nothing is charging whatever their row
    // says, and the row itself is left exactly as it is — this is a statement
    // about which email to send, not a correction to the membership.
    const renewalType = nothingWillCollect ? "manual" : r.renewalType;

    // Auto-renewers whose card is failing are already in the card-update flow: the
    // failed-payment reminder owns them.
    //
    // 🛑 The DERIVED type: a card cannot fail without a subscription, so a stale
    // `payment_failed_at` on a membership nothing is collecting must not silence
    // its reminders.
    if (renewalType === "auto" && r.paymentFailedAt) continue;
    // 🛑 Nothing while a renewal waits for bank authentication
    // (`invoice.payment_action_required`), and NOT scoped to `auto` as the line
    // above is. The member has one errand, and every reminder here contradicts it.
    if (r.paymentActionRequiredAt) continue;

    // A free year nothing will charge gets its own, longer cadence: the member
    // is the only thing that can act and has never paid the Society anything, so
    // one notice a fortnight out is not enough (MEMBERSHIP_INTRO_OFFSETS says
    // why). A free year with a card added is an auto-renewal, and gets the
    // auto-renewer's notice (`membershipCadence` says why).
    const cadence = membershipCadence({ introductoryUntil: r.introductoryUntil, currentPeriodEnd: end, hasSubscription: r.stripeSubscriptionId != null, renewalType: r.renewalType });
    const offset = dueOffset(membershipCadenceOffsets(cadence), end.getTime(), now.getTime());
    if (offset == null) continue;

    const kind = membershipReminderKind(renewalType, offset, end.getUTCFullYear());
    due.push({
      memberId: r.memberId,
      email: r.email,
      firstName: r.firstName,
      // The DERIVED type, so `membershipReminderMail` picks the template that matches
      // the cadence this reminder was scheduled on.
      renewalType,
      offset,
      kind,
      currentPeriodEnd: end,
      tierName: r.tierName,
      tierSlug: r.tierSlug,
      studentCheckAnsweredAt: r.studentCheckAnsweredAt,
      asksStillTraining: r.asksStillTraining,
      cadence,
      pricePennies: r.pricePennies,
      currency: r.currency,
      cardLast4: r.cardLast4,
    });
  }
  return unsent(due);
}

// A reminder resolved to its catalogue key + placeholders — the send goes through
// sendSystemEmail (the chokepoint), never a raw sender.
//
// `keptCtaUrl` replaces the button's link in the copy kept on the member's
// timeline, for a link that opens the account (the cut-over welcome's
// set-password link): staff read the timeline, and the send itself is unchanged.
type ReminderMail = { key: SystemEmailKey; vars: Record<string, string>; ctaUrl: string; keptCtaUrl?: string; needsTwoFactor?: boolean };

/** Exported for tests: a pure mapping from a due reminder to the catalogue email it
 *  should become. Which email a student gets is the whole point of the ask, so it's
 *  worth asserting directly rather than only through a live send. */
export function membershipReminderMail(r: MembershipReminder): ReminderMail {
  const date = longDate(r.currentPeriodEnd);
  const price = pounds(r.pricePennies);
  // Every template this function chooses opens "Dear <first name>,", as the
  // receipts and the welcome do.
  const vars = { first_name: r.firstName, tier: r.tierName, date, price };
  const studentAsk = needsStudentCheck({ asksStillTraining: r.asksStillTraining, answeredAt: r.studentCheckAnsweredAt, currentPeriodEnd: r.currentPeriodEnd });

  // 🛑 The free year is a different email, and it is checked FIRST. Everything
  // below assumes a card Stripe will charge or a habit of renewing; somebody
  // finishing a card-less free year has neither. This asks for a card instead
  // (decision 4). Only on the free year's own cadence: a free-year member who
  // has added a card is on the auto cadence and gets the auto-renewer's notice.
  //
  // 🛑 And it carries the student question rather than losing to it. Below, a
  // student who has not answered gets the student template INSTEAD of the plain
  // notice; here that would drop the money, the date and "nothing will be taken
  // automatically". So the year-one case has its own pair, the student half with
  // the question below the money (docs/membership-tiers.md (d)).
  //
  // 🛑 The CTA is /account, never `/join?tier=<slug>`: `/join` renders "already a
  // member" with no form for a member inside their free year (`alreadyOn`,
  // src/pages/join.astro). The account card's button reads the member's own row
  // (`freeYearAwaitsCard`).
  if (r.cadence === "free-year") {
    const key = studentAsk ? "membership-first-year-ending-student" : "membership-first-year-ending";
    return { key, vars, ctaUrl: `${BASE}/account` };
  }

  // A student who hasn't answered for this cycle gets the version that asks. The
  // ask rides the reminder they already get: asked at renewal only, never a
  // separate annual email.
  if (studentAsk) {
    const key = r.renewalType === "auto" ? "membership-renewal-advance-student" : "membership-renewal-due-student";
    // Path verified against src/pages/account/student-status.astro, not typed from
    // memory — a wrong URL here is a dead link in the one email that needs a click.
    return { key, vars, ctaUrl: `${BASE}/account/student-status` };
  }

  // The auto-renewer's notice opens /account: it carries the "check your
  // details" ask (the page's "Edit your details") and the auto-renewal switch,
  // which lives only there.
  if (r.renewalType === "auto") {
    const card = r.cardLast4 ? ` on the card ending ${r.cardLast4}` : "";
    return { key: "membership-renewal-advance", vars: { ...vars, card }, ctaUrl: `${BASE}/account` };
  }
  return { key: "membership-renewal-due", vars, ctaUrl: `${BASE}/account` };
}

// ── The saved card is about to run out ───────────────────────────────────────
//
// 🛑 Stripe's own "Send emails about expiring cards" switch is OFF and stays
// off: every email a member gets is the Society's. This is its replacement.
//
// It reads `memberships.card_exp_month` / `card_exp_year`, which arrive with the
// brand and last four at every capture point and are refreshed by
// `payment_method.attached` (a portal card change) and
// `payment_method.automatically_updated` (the networks reissuing the card).
// Without that second event this notice would be noise: Stripe's Account
// Updater fixes most expiring cards on its own.

type CardExpiryReminder = {
  memberId: string;
  email: string;
  firstName: string;
  kind: string;
  cardBrand: string | null;
  cardLast4: string;
  expMonth: number;
  expYear: number;
  currentPeriodEnd: Date;
};

/** Memberships whose saved card runs out inside the reminder window and that
 *  haven't been told about THIS card yet. Pure read — no send, and no call to
 *  Stripe: the columns are the record, kept current by the two payment-method
 *  events. `asIf`: that one membership only, as a change would leave it. */
export async function collectDueCardExpiryReminders(now: Date = new Date(), asIf?: MembershipAsIf): Promise<CardExpiryReminder[]> {
  const found = await db
    .select({
      memberId: members.id,
      email: members.email,
      firstName: members.firstName,
      cardBrand: memberships.cardBrand,
      cardLast4: memberships.cardLast4,
      expMonth: memberships.cardExpMonth,
      expYear: memberships.cardExpYear,
      currentPeriodEnd: memberships.currentPeriodEnd,
    })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    .where(
      and(
        // 🛑 "ONLY WHEN A SUBSCRIPTION WILL ACTUALLY CHARGE THAT CARD" IS FIVE
        // CONDITIONS, and each of them is somebody this email would be wrong for.
        //
        //   active + auto + a subscription  — a manual renewer's saved card
        //     collects nothing, so its expiry is not the Society's business; the
        //     renewal notices already ask them to act.
        //   cancelAt null                   — a member who has turned
        //     auto-renewal off has decided to leave. Chasing them for a card is
        //     the reading of their decision they least want.
        //   paymentFailedAt / paymentActionRequiredAt null — they already have
        //     one errand about this exact card, and it is more urgent than this
        //     one. Two asks about one card is how a member ends up doing
        //     neither. The same rule, for the same reason, as the renewal
        //     notices above.
        asIf ? eq(memberships.id, asIf.membershipId) : eq(memberships.status, "active"),
        eq(memberships.renewalType, "auto"),
        isNotNull(memberships.stripeSubscriptionId),
        isNull(memberships.cancelAt),
        isNull(memberships.paymentFailedAt),
        isNull(memberships.paymentActionRequiredAt),
        // The email names the card and the next renewal date. A row missing any
        // of the three has nothing to say rather than something vague to say —
        // and a null expiry is every card captured before migration
        // 20260906T105249, which fills in at the member's next renewal.
        isNotNull(memberships.cardLast4),
        isNotNull(memberships.cardExpMonth),
        isNotNull(memberships.cardExpYear),
        asIf ? undefined : isNotNull(memberships.currentPeriodEnd),
        isNull(members.deletedAt),
      ),
    );
  const rows = asIf ? (asIf.status === "active" && asIf.currentPeriodEnd ? found.map((r) => ({ ...r, currentPeriodEnd: asIf.currentPeriodEnd })) : []) : found;

  const due: CardExpiryReminder[] = [];
  for (const r of rows) {
    const expiresMs = cardExpiryMs(r.expMonth, r.expYear);
    if (expiresMs == null) continue; // a month/year pair Stripe could not have sent
    const offset = dueOffset(CARD_EXPIRY_OFFSETS, expiresMs, now.getTime());
    if (offset == null) continue; // too early, or the card has already died
    const kind = cardExpiryReminderKind(offset, r.expYear!, r.expMonth!);
    due.push({
      memberId: r.memberId,
      email: r.email,
      firstName: r.firstName,
      kind,
      cardBrand: r.cardBrand,
      cardLast4: r.cardLast4!,
      expMonth: r.expMonth!,
      expYear: r.expYear!,
      currentPeriodEnd: r.currentPeriodEnd!,
    });
  }
  return unsent(due);
}

/** Exported for tests: the pure mapping from a due card to the email it becomes.
 *  The CTA is `/account` — the Billing Portal opens from there, and a member with
 *  no Stripe customer gets setup-mode Checkout from the same button. */
export function cardExpiryMail(r: CardExpiryReminder): ReminderMail {
  const date = longDate(r.currentPeriodEnd);
  return {
    key: "membership-card-expiring",
    vars: {
      first_name: r.firstName,
      // `cardLabel` is the same formatter the account page's payment line uses,
      // so the email names the card in the words the member has already read
      // there. `cardLast4` is non-null by the query, so this cannot be null.
      card: cardLabel(r.cardBrand, r.cardLast4) ?? "your saved card",
      expiry: cardExpiryLabel(r.expMonth, r.expYear),
      date,
    },
    ctaUrl: `${BASE}/account`,
  };
}

// ── UKCP registration renewal ────────────────────────────────────────────────

/** `fiveYear`: the year is one of the registrant's five-year years, so the
 *  reminder is the five-year re-accreditation's, on the same days and under
 *  the same once-only key (a member has one submission a year, so one
 *  reminder per band, whichever kind). */
type RegistrationReminder = { memberId: string; email: string; firstName: string; offset: number; kind: string; year: number; round: UkcpRound; fiveYear: boolean };

/** UKCP-registered members who haven't renewed for their round's open year and
 *  are within a reminder window before its (advisory) deadline: 30 June in the
 *  June round, 31 October in the October round. Each round is empty until its
 *  year has closed (1 Jun, 1 Oct) and within a window. Pure read — no send.
 *
 *  🛑 A GROUP SEND: every registrant in a round shares its deadline, so the
 *  first run of each window returns that round's whole register
 *  (`REMINDER_DATING`). */
export async function collectDueRegistrationReminders(now: Date = new Date()): Promise<RegistrationReminder[]> {
  const due: RegistrationReminder[] = [];
  for (const round of UKCP_ROUNDS) due.push(...(await dueInRound(round, now)));
  // The UKCP renewals switch: off, nobody; testers only, the testers.
  return ukcpRenewalViewers(due);
}

async function dueInRound(round: UkcpRound, now: Date): Promise<RegistrationReminder[]> {
  const year = submittableRegistrationYear(round, now);
  if (!isCycleFinished(year, round, now)) return []; // renewal not open yet
  const offset = dueOffset(REGISTRATION_OFFSETS, registrationDeadlineMs(year, round), now.getTime());
  if (offset == null) return []; // outside every window (too early, or deadline passed)

  const registrants = await db
    .select({ memberId: members.id, email: members.email, firstName: members.firstName, firstRegistered: members.ukcpFirstRegistered })
    .from(members)
    .where(and(eq(members.ukcpRegistered, true), eq(members.ukcpRound, round), isNull(members.deletedAt)));

  // A member who has already SUBMITTED (or had approved/confirmed) for this year
  // is done — only a not-yet-submitted registrant (no row, or a lingering draft)
  // gets nudged. A member has one submission a year, whichever round it was
  // filed in.
  const submitted = new Set(
    (
      await db
        .select({ memberId: accreditationSubmissions.memberId })
        .from(accreditationSubmissions)
        .where(and(eq(accreditationSubmissions.year, year), inArray(accreditationSubmissions.status, [...RENEWAL_IN_STATUSES])))
    ).map((s) => s.memberId),
  );

  // 🛑 Not before the cut-over welcome (services/welcome-gate.ts).
  const gate = await welcomeGate(registrants.map((m) => m.memberId));
  const due: RegistrationReminder[] = [];
  for (const m of registrants) {
    if (submitted.has(m.memberId) || gate.awaiting(m.memberId)) continue;
    const kind = registrationReminderKind(offset, year);
    const fiveYear = renewalKindFor(year, m.firstRegistered, round) === "five_year";
    due.push({ memberId: m.memberId, email: m.email, firstName: m.firstName, offset, kind, year, round, fiveYear });
  }
  return unsent(due);
}

/** Exported for tests: a registrant's reminder, the five-year
 *  re-accreditation's in one of their five-year years, naming their round's
 *  deadline ("30 June"), the date its windows count down to. No year: the
 *  reminder goes in the weeks before it, and the period names the year. */
export function registrationReminderMail(r: RegistrationReminder): ReminderMail {
  // "Dear <first name>," here too — see `membershipReminderMail`.
  return {
    key: r.fiveYear ? "reaccreditation-due" : "registration-renewal-due",
    vars: { first_name: r.firstName, period: periodLabel(r.year, r.round), deadline: dayMonthKey(roundDeadline(r.year, r.round)) },
    ctaUrl: `${BASE}/account/accreditation`,
  };
}

// ── The five-year re-accreditation's heads-up ───────────────────────────────

type HeadsUp = { memberId: string; email: string; firstName: string; kind: string; year: number; round: UkcpRound };

/** Registrants whose round year now beginning is one of their five-year years,
 *  in the first `REACCREDITATION_HEADS_UP_DAYS` of it, not yet told. Pure read,
 *  no send.
 *
 *  🛑 A GROUP SEND, LIKE THE REGISTRATION REMINDER: dated off the day a round's
 *  year begins, which every registrant in the round shares, so the first run of
 *  each window reaches every registrant re-accrediting in that year: about a
 *  fifth of the round (`REMINDER_DATING`). */
export async function collectDueReaccreditationHeadsUps(now: Date = new Date()): Promise<HeadsUp[]> {
  const due: HeadsUp[] = [];
  for (const round of UKCP_ROUNDS) {
    const year = currentRegistrationYear(round, now);
    if (dueOffset([REACCREDITATION_HEADS_UP_DAYS], reaccreditationHeadsUpCloseMs(year, round), now.getTime()) == null) continue;
    const registrants = await db
      .select({ memberId: members.id, email: members.email, firstName: members.firstName, firstRegistered: members.ukcpFirstRegistered })
      .from(members)
      .where(and(eq(members.ukcpRegistered, true), eq(members.ukcpRound, round), isNotNull(members.ukcpFirstRegistered), isNull(members.deletedAt)));
    const kind = reaccreditationHeadsUpKind(year);
    // 🛑 Not before the cut-over welcome (services/welcome-gate.ts).
    const gate = await welcomeGate(registrants.map((m) => m.memberId));
    for (const m of registrants) {
      if (gate.awaiting(m.memberId)) continue;
      if (!m.firstRegistered || !isFiveYearYear(year, m.firstRegistered, round)) continue;
      due.push({ memberId: m.memberId, email: m.email, firstName: m.firstName, kind, year, round });
    }
  }
  // The UKCP renewals switch, as the registration reminder.
  return unsent(await ukcpRenewalViewers(due));
}

/**
 * The UKCP reminders the next run would send one person if their register
 * said this: the registration reminder (or the five-year one) and the
 * five-year heads-up, chosen as `dueInRound` and
 * `collectDueReaccreditationHeadsUps` choose them, less any already sent. For
 * a card that changes the register (services/agent-people-records.ts). A read.
 */
export async function ukcpRemindersFor(
  m: { memberId: string; registered: boolean; round: UkcpRound; firstRegistered: string | null },
  now: Date = new Date(),
): Promise<SystemEmailKey[]> {
  if (!m.registered || !(await canSeeUkcpRenewals(m.memberId))) return [];
  if ((await welcomeGate([m.memberId])).awaiting(m.memberId)) return [];
  const keys: SystemEmailKey[] = [];
  const year = submittableRegistrationYear(m.round, now);
  const offset = isCycleFinished(year, m.round, now) ? dueOffset(REGISTRATION_OFFSETS, registrationDeadlineMs(year, m.round), now.getTime()) : null;
  if (offset != null) {
    const [done] = await db
      .select({ id: accreditationSubmissions.id })
      .from(accreditationSubmissions)
      .where(and(eq(accreditationSubmissions.memberId, m.memberId), eq(accreditationSubmissions.year, year), inArray(accreditationSubmissions.status, [...RENEWAL_IN_STATUSES])))
      .limit(1);
    if (!done && (await unsent([{ memberId: m.memberId, kind: registrationReminderKind(offset, year) }])).length > 0) {
      keys.push(renewalKindFor(year, m.firstRegistered, m.round) === "five_year" ? "reaccreditation-due" : "registration-renewal-due");
    }
  }
  const current = currentRegistrationYear(m.round, now);
  if (m.firstRegistered && isFiveYearYear(current, m.firstRegistered, m.round) && dueOffset([REACCREDITATION_HEADS_UP_DAYS], reaccreditationHeadsUpCloseMs(current, m.round), now.getTime()) != null) {
    if ((await unsent([{ memberId: m.memberId, kind: reaccreditationHeadsUpKind(current) }])).length > 0) keys.push("reaccreditation-heads-up");
  }
  return keys;
}

/** Exported for tests: the heads-up, its button opening the year it covers. */
export function headsUpMail(r: HeadsUp): ReminderMail {
  return {
    key: "reaccreditation-heads-up",
    vars: { first_name: r.firstName, period: periodLabel(r.year, r.round) },
    ctaUrl: `${BASE}/account/accreditation?year=${r.year}`,
  };
}

// ── The annual round for a membership nobody bills ───────────────────────────
//
// 🛑 The kinds above are all dated off a renewal, and a life member has none:
// `collectDueMembershipReminders` requires a non-null `current_period_end`.
// Life members still walk the annual round, with no payment: they confirm their
// contact details and their listing like anyone else.
//
// 🛑 The banner's backstop, not a second ask. `renewalIsDue`
// (services/required-actions.ts) shows a life member the renewal banner on every
// page until they confirm the cycle. What it cannot reach is somebody who
// does not sign in, and a life member has no renewal, invoice or card to bring
// them back. So one email, 30 days before the cycle closes
// (ANNUAL_CHECK_OFFSETS).
//
// TIER, NEVER SLUG. `tierIsBillable` is the one definition of "nobody is ever
// billed for this" (lib/membership-tiers.ts), so a new granted or £0 tier is
// picked up with no edit.

type AnnualCheck = {
  memberId: string;
  email: string;
  firstName: string;
  kind: string;
  offset: number;
  /** The anniversary this cycle runs to — the date the email names. */
  cycleEnd: Date;
  tierName: string;
};

/** Members on an unbillable tier whose cycle closes inside the reminder window
 *  and who have not confirmed it. Pure read — no send. */
export async function collectDueAnnualChecks(now: Date = new Date(), asIf?: MembershipAsIf): Promise<AnnualCheck[]> {
  // 🛑 THE PREDICATE IS APPLIED IN TYPESCRIPT, TO THE TIERS TABLE, AND THE IDS
  // NARROW THE QUERY. Writing `billing_interval IS NULL OR price_pennies = 0`
  // into the WHERE clause would be a second copy of `tierIsBillable` in SQL,
  // free to drift from the real one the day a third way of granting a tier is
  // added. There are a handful of tiers, so reading them costs nothing.
  const tiers = await db
    .select({ id: membershipTiers.id, name: membershipTiers.name, billingInterval: membershipTiers.billingInterval, pricePennies: membershipTiers.pricePennies })
    .from(membershipTiers);
  const unbillable = tiers.filter((t) => !tierIsBillable(t));
  if (unbillable.length === 0) return [];
  const tierNameById = new Map(unbillable.map((t) => [t.id, t.name]));

  const rows = await db
    .select({
      memberId: members.id,
      email: members.email,
      firstName: members.firstName,
      tierId: memberships.tierId,
      cancelAt: memberships.cancelAt,
      paymentActionRequiredAt: memberships.paymentActionRequiredAt,
    })
    .from(memberships)
    .innerJoin(members, eq(members.id, memberships.memberId))
    .where(
      and(
        asIf ? eq(memberships.id, asIf.membershipId) : eq(memberships.status, "active"),
        inArray(
          memberships.tierId,
          unbillable.map((t) => t.id),
        ),
        isNull(members.deletedAt),
      ),
    );

  if (asIf && asIf.status !== "active") return [];
  // 🛑 Not before the cut-over welcome (services/welcome-gate.ts).
  const gate = await welcomeGate(rows.map((r) => r.memberId));
  const due: AnnualCheck[] = [];
  for (const r of rows) {
    if (gate.awaiting(r.memberId)) continue;
    // The same two suppressions `renewalIsDue` makes before it reaches its own
    // unbillable branch, so the email and the renewal banner agree about who
    // is being asked. Neither is reachable for a granted membership today —
    // there is no subscription to cancel and no payment to authenticate — but
    // they are cheap, and a tier priced at zero that once had a subscription is
    // not a shape worth assuming away.
    if (r.cancelAt) continue;
    if (r.paymentActionRequiredAt) continue;

    // 🛑 `renewalCycleEnd`, NOT `lifeCycleEnd` DIRECTLY, even though this list is
    // unbillable by construction and the two would agree. It is the function the
    // banner asks, so the email is dated off the same anniversary by identity
    // rather than by two call sites happening to compute the same thing — and
    // `hasConfirmedThisCycle` below resolves the cycle through it as well, so
    // the date this email names and the date the skip is judged against cannot
    // come apart.
    const cycleEnd = await renewalCycleEnd(r.memberId, now);
    if (!cycleEnd) continue; // no `started_at` — nothing of the member's own to date this off

    const offset = dueOffset(ANNUAL_CHECK_OFFSETS, cycleEnd.getTime(), now.getTime());
    if (offset == null) continue;

    // Already walked the round for this cycle, at sign-in or from last year's
    // email. Asked before `alreadySent` because it is the commoner answer and
    // the truer one: the log says whether we wrote, this says whether they did
    // the thing we would be writing about.
    if (await hasConfirmedThisCycle(r.memberId, now)) continue;

    const kind = annualCheckReminderKind(offset, toCycleKey(cycleEnd));
    due.push({ memberId: r.memberId, email: r.email, firstName: r.firstName, kind, offset, cycleEnd, tierName: tierNameById.get(r.tierId) ?? "Membership" });
  }
  return unsent(due);
}

/** Exported for tests: the pure mapping from a due annual check to its email.
 *
 *  The CTA is `/renew` and carries no `?next=` — the funnel and the wizard do
 *  the rest. A member who clicks lands on the round itself; one who ignores it
 *  and signs in elsewhere later is intercepted to the same place. */
export function annualCheckMail(r: AnnualCheck): ReminderMail {
  // "Dear <first name>," here too — see `membershipReminderMail`.
  const date = longDate(r.cycleEnd);
  return { key: "membership-annual-check", vars: { first_name: r.firstName, tier: r.tierName, date }, ctaUrl: `${BASE}/renew` };
}

// ── Send + log ───────────────────────────────────────────────────────────────

/** Has this exact reminder already been logged to the member? The once-only
 *  guard, shared with the lapse notice (services/lapse-memberships.ts).
 *
 *  🛑 A ROW THAT WENT TO THE REDIRECT ADDRESS, OR WAS HELD BACK BY STAFF-ONLY,
 *  IS NOT THE MEMBER HAVING IT. While `EMAIL_REDIRECT_TO` or `EMAIL_ONLY_TO` is
 *  set it still counts, because sending again would only reach the same
 *  redirect inbox, or nobody. Once the mode is cleared it stops counting
 *  (`reachedMember`, lib/email-only-to.ts), so a member reminded or told of a
 *  lapse only at the UAT address, or not at all, is sent the real one. A
 *  staff member's staff-only row counts: theirs went. */
export async function alreadySent(memberId: string, kind: string): Promise<boolean> {
  return (await alreadySentAll([{ memberId, kind }])).size > 0;
}

const sentKey = (memberId: string, kind: string): string => `${memberId} ${kind}`;

/** `alreadySent` for a whole band in one query: the pairs already sent, by
 *  `sentKey`. The same reading of each pair's rows as `alreadySent`. */
async function alreadySentAll(pairs: readonly { memberId: string; kind: string }[]): Promise<Set<string>> {
  const sent = new Set<string>();
  if (pairs.length === 0) return sent;
  const wanted = new Set(pairs.map((p) => sentKey(p.memberId, p.kind)));
  const rows = await db
    .select({ memberId: memberCommunications.memberId, kind: memberCommunications.kind, redirectedTo: memberCommunications.redirectedTo })
    .from(memberCommunications)
    .where(and(inArray(memberCommunications.memberId, [...new Set(pairs.map((p) => p.memberId))]), inArray(memberCommunications.kind, [...new Set(pairs.map((p) => p.kind))])));
  const stamps = new Map<string, { memberId: string; redirectedTo: (string | null)[] }>();
  for (const r of rows) {
    const key = sentKey(r.memberId, r.kind);
    if (!wanted.has(key)) continue;
    const entry = stamps.get(key) ?? { memberId: r.memberId, redirectedTo: [] };
    entry.redirectedTo.push(r.redirectedTo);
    stamps.set(key, entry);
  }
  const diverting = isDiverting();
  for (const [key, { memberId, redirectedTo }] of stamps) {
    const staffNow = !diverting && redirectedTo.includes(STAFF_ONLY_STAMP) && (await isStaffMember(memberId));
    const email = !diverting && redirectedTo.some((stamp) => onlyToStampAddresses(stamp)) ? await signInAddress(memberId) : null;
    if (diverting || redirectedTo.some((stamp) => reachedMember(stamp, staffNow, email))) sent.add(key);
  }
  return sent;
}

/** For each of these rows, whether its member really had it: nothing held it
 *  back or diverted it. `alreadySent` without its "while the mode is on". */
export async function reachedAmong(rows: readonly { memberId: string; redirectedTo: string | null }[]): Promise<(r: { memberId: string; redirectedTo: string | null }) => boolean> {
  const staff = new Set<string>();
  const addresses = new Map<string, string | null>();
  for (const r of rows) {
    if (r.redirectedTo === STAFF_ONLY_STAMP && !staff.has(r.memberId) && (await isStaffMember(r.memberId))) staff.add(r.memberId);
    if (onlyToStampAddresses(r.redirectedTo) && !addresses.has(r.memberId)) addresses.set(r.memberId, await signInAddress(r.memberId));
  }
  return (r) => reachedMember(r.redirectedTo, staff.has(r.memberId), addresses.get(r.memberId));
}

/** The member's sign-in address now, for reading a list-mode stamp. */
async function signInAddress(memberId: string): Promise<string | null> {
  const [m] = await db.select({ email: members.email }).from(members).where(eq(members.id, memberId));
  return m?.email ?? null;
}

/** The due reminders not already sent, in their order: one query a band.
 *  The lapse job's notices go through it too. */
export async function unsent<T extends { memberId: string; kind: string }>(due: T[]): Promise<T[]> {
  const sent = await alreadySentAll(due);
  return due.filter((d) => !sent.has(sentKey(d.memberId, d.kind)));
}

/** `taken`: another run has this reminder; nothing was tried. */
export type ReminderOutcome = { ok: true } | { ok: false; error: string; refused?: MissedEmail; unanswered?: true; taken?: true };

/** What the sends of one run have met, across every kind of it. */
export type SendRun = {
  refused: MissedEmail[];
  unansweredInARow: number;
  /** Given up: nothing more is tried, and the rest stay due. */
  stopped: boolean;
};

export const newSendRun = (): SendRun => ({ refused: [], unansweredInARow: 0, stopped: false });

/** The welcome reminders' guard: a few unanswered sends in a row mean the
 *  service is down, and each further one could use up another member's
 *  reminder. A refusal by the list never reached SES, so it says nothing. */
export function noteOutcome(run: SendRun, outcome: ReminderOutcome): void {
  if (!outcome.ok && outcome.taken) return;
  if (!outcome.ok && outcome.refused) {
    run.refused.push(outcome.refused);
    return;
  }
  run.unansweredInARow = !outcome.ok && outcome.unanswered ? run.unansweredInARow + 1 : 0;
  if (run.unansweredInARow >= WELCOME_REMINDER_TRANSIENT_STOP) run.stopped = true;
}

/** How far back a run looks for emails not confirmed as sent, so a notice that
 *  could not be sent is tried again on later days. */
const UNCONFIRMED_DAYS = 7;

/** Tell staff of those the list refused in a run, in one notice. Never
 *  throws. */
export async function tellStaffOfRefused(run: SendRun): Promise<void> {
  await tellStaffMissed("refused", { one: "A renewal email couldn’t be sent", many: "Renewal emails couldn’t be sent" }, run.refused);
}

/** How old a claimed row is before the daily read calls it missed: younger,
 *  its send may still be in flight. */
const UNCONFIRMED_SETTLE_MS = 15 * 60_000;

/** One notice of the emails not confirmed as sent, every claimed kind's
 *  (the welcome and its reminders report their own), read from the log so none
 *  is lost with a run or a deploy. One still queued to be sent again is left.
 *  Only the reminders job asks. Never throws. */
export async function tellStaffOfUnconfirmed(now: number = Date.now()): Promise<void> {
  try {
    const { WELCOME_KIND } = await import("./onboarding.js");
    const { queuedResendClaims } = await import("./jobs.js");
    const rows = await db
      .select({ id: memberCommunications.id, memberId: memberCommunications.memberId, subject: memberCommunications.subject, kind: memberCommunications.kind, ref: memberCommunications.externalRef, sentAt: memberCommunications.sentAt })
      .from(memberCommunications)
      .where(
        and(
          eq(memberCommunications.body, WELCOME_UNCONFIRMED),
          notInArray(memberCommunications.kind, [WELCOME_KIND, ...WELCOME_REMINDER_KINDS]),
          gte(memberCommunications.sentAt, new Date(now - UNCONFIRMED_DAYS * 86_400_000)),
        ),
      );
    const queued = await queuedResendClaims();
    // The run that asks has finished its own renewal sends.
    const renewal = (kind: string | null) => /^(renewal|card-expiry|membership-lapsed):/.test(kind ?? "");
    const due = rows.filter((r) => !queued.has(r.id) && (renewal(r.kind) || r.sentAt.getTime() <= now - UNCONFIRMED_SETTLE_MS));
    // The sender's own once-key, so none is told twice.
    const missed = (list: typeof due) => list.map((r) => ({ memberId: r.memberId, subject: r.subject, once: (r.ref ?? r.kind ?? r.id).split(" ")[0]! }));
    await tellStaffMissed("unconfirmed", { one: "A renewal email is not confirmed as sent", many: "Renewal emails are not confirmed as sent" }, missed(due.filter((r) => renewal(r.kind))));
    await tellStaffMissed("unconfirmed", { one: "An email is not confirmed as sent", many: "Emails are not confirmed as sent" }, missed(due.filter((r) => !renewal(r.kind))));
  } catch (e) {
    console.error(`[renewal-reminders] unconfirmed emails not read (${e instanceof Error ? e.message : String(e)})`);
  }
}

/** One renewal whichever of its reminders was due: the kind without its `T-n`. */
const onceFor = (kind: string): string => kind.replace(/:T-\d+/, "");

/** Send one reminder through the system-email chokepoint and log it (the log row
 *  is the idempotency key). Exported for the integration test's delivery path.
 *
 *  🛑 The row is claimed BEFORE the send (services/email-claim.ts), so two runs
 *  that overlap send one, and one SES did not answer for is left not confirmed,
 *  as a welcome is, and never sent again.
 *
 *  🛑 A failure returns its reason. A send that certainly did not leave gives its
 *  row back, so without it a run that was refused wholesale reads like a run with
 *  nothing to do. Callers count these and log ONE line per kind, not one per
 *  failure.
 *
 *  `refused`: the do-not-email list stopped it, so it will be refused again
 *  tomorrow and the caller tells staff. `unanswered`: SES or the network
 *  faltered, which counts towards stopping the run (`noteOutcome`). */
export async function deliverReminder(
  to: { memberId: string; email: string; kind: string },
  mail: ReminderMail,
): Promise<ReminderOutcome> {
  const opts = { vars: mail.vars, ctaUrl: mail.ctaUrl, needsTwoFactor: mail.needsTwoFactor };
  const { subject } = await resolveSystemEmail(mail.key, opts);
  const claim = await claimEmail({ memberId: to.memberId, kind: to.kind, externalRef: onceRef(to.kind), subject });
  if (!claim) return { ok: false, error: "another run has it", taken: true };
  const { result, text } = await sendSystemEmail(mail.key, to.email, opts);
  await settleClaim(claim, result, mail.keptCtaUrl === undefined ? text : text.replaceAll(mail.ctaUrl, mail.keptCtaUrl));
  if (result.ok) return { ok: true };
  const error = result.detail ? `${result.reason}: ${result.detail}` : result.reason;
  if (!refusedByList(result)) return { ok: false, error, ...(result.reason === "error" && result.cause === "transient" ? { unanswered: true as const } : {}) };
  return { ok: false, error, refused: { memberId: to.memberId, subject, once: onceFor(to.kind) } };
}

// ── The run ──────────────────────────────────────────────────────────────────

/** One kind's outcome for one run. */
export type ReminderKindResult = {
  /** How many were due. */
  due: number;
  /** Delivered and logged. */
  sent: number;
  /** Attempted, and the sender rejected it. No row written for these, so they
   *  are due again on the next run. */
  failed: number;
  /** The first sender error of the run, so a log line carries a cause and not
   *  just a count. */
  firstError?: string;
};

export type RenewalRemindersResult = {
  emailLive: boolean;
  membership: ReminderKindResult;
  cardExpiry: ReminderKindResult;
  registration: ReminderKindResult;
  annualCheck: ReminderKindResult;
  fiveYearHeadsUp: ReminderKindResult;
  /** Given up part way: SES was not answering. */
  stopped?: true;
};

const NOTHING_DUE: ReminderKindResult = { due: 0, sent: 0, failed: 0 };

/** One line an operator can read, per kind, in the job log. */
export function describeKind(label: string, r: ReminderKindResult): string {
  const failed = r.failed ? `, ${r.failed} failed` : "";
  return `${label} ${r.sent}/${r.due}${failed}`;
}

type Recipient = { memberId: string; email: string; kind: string };

/** One kind's send loop. Exported for tests.
 *
 *  🛑 NO LIMIT ON THE LIST'S LENGTH. A real day's list is always sent that day.
 *  What keeps it to the members it is meant for is that every kind is dated off
 *  something the member owns (`REMINDER_DATING`), and
 *  tests/integration/reminders-year.integration.test.ts holds every morning of
 *  a simulated year to those dates. */
export async function sendReminderKind<T extends Recipient>(label: string, due: T[], toMail: (r: T) => ReminderMail, run: SendRun = newSendRun()): Promise<ReminderKindResult> {
  let sent = 0;
  let failed = 0;
  let firstError: string | undefined;
  for (const r of due) {
    if (run.stopped) break;
    const outcome = await deliverReminder(r, toMail(r));
    noteOutcome(run, outcome);
    if (outcome.ok) sent += 1;
    else if (!outcome.taken) {
      failed += 1;
      firstError ??= outcome.error;
    }
  }
  // One line for the whole kind, carrying the first cause: a line per failure
  // hides the count in the noise.
  if (failed > 0) console.error(`[renewal-reminders] ${label}: ${failed} of ${due.length} rejected by the sender — first was "${firstError}"`);
  return { due: due.length, sent, failed, ...(firstError ? { firstError } : {}) };
}

/** The five due-lists. A seam, so the run can be tested without a database and
 *  without hand-building rows that satisfy every cadence constant — those move,
 *  and a test of the send loop should not break when they do. Production always
 *  uses the real collectors below. */
export type ReminderSources = {
  membership: (now: Date) => Promise<MembershipReminder[]>;
  cardExpiry: (now: Date) => Promise<CardExpiryReminder[]>;
  registration: (now: Date) => Promise<RegistrationReminder[]>;
  annualCheck: (now: Date) => Promise<AnnualCheck[]>;
  fiveYearHeadsUp: (now: Date) => Promise<HeadsUp[]>;
};

/** Production's wiring. Exported so a test can pin WHICH kinds the daily job
 *  runs, and `REMINDER_DATING` below makes whoever adds one say how it is dated.
 *
 *  🛑 `annualCheck` is dated off the anniversary of `memberships.started_at`,
 *  through the same `renewalCycleEnd` the renewal banner uses: a date each
 *  member owns, spread across the calendar, so no day has the whole list due. */
export const LIVE_SOURCES: ReminderSources = {
  membership: collectDueMembershipReminders,
  cardExpiry: collectDueCardExpiryReminders,
  registration: collectDueRegistrationReminders,
  annualCheck: collectDueAnnualChecks,
  fiveYearHeadsUp: collectDueReaccreditationHeadsUps,
};

/**
 * Where each kind's date comes from.
 *
 *   own-row      membership   memberships.current_period_end
 *                cardExpiry   the member's saved card, card_exp_month / card_exp_year
 *                             on their membership. Every card ending in one month
 *                             falls due on one morning, but whose card ends when
 *                             is the member's own, not a group anybody chose.
 *                annualCheck  the anniversary of memberships.started_at
 *   shared-date  registration the UKCP deadline of the registrant's round,
 *                             30 June or 31 October, the same for everyone in
 *                             it, so the first run of each window is that
 *                             round's whole register by design.
 *                fiveYearHeadsUp  the first day of the round's year, 1 June or
 *                             1 October, to the registrants it is a five-year
 *                             year for: a fraction of the round, together.
 *
 * 🛑 A KIND DATED OFF NOTHING THE MEMBER OWNS selects the whole membership on
 * one morning. tests/integration/reminders-year.integration.test.ts models
 * every kind listed here and fails on one it does not know, so a new kind says
 * how it is dated here, and gets a band there, before it can ship.
 */
export const REMINDER_DATING = {
  membership: "own-row",
  cardExpiry: "own-row",
  registration: "shared-date",
  annualCheck: "own-row",
  fiveYearHeadsUp: "shared-date",
} as const satisfies Record<keyof ReminderSources, "own-row" | "shared-date">;

/** The daily job. Self-gates on email being live — a no-op that ships dormant now
 *  and switches on with the SES keys, writing no log rows until then. Each kind
 *  is sent and counted on its own. */
export async function runRenewalReminders(now: Date = new Date(), sources: ReminderSources = LIVE_SOURCES): Promise<RenewalRemindersResult> {
  if (!isEmailConfigured()) {
    return { emailLive: false, membership: NOTHING_DUE, cardExpiry: NOTHING_DUE, registration: NOTHING_DUE, annualCheck: NOTHING_DUE, fiveYearHeadsUp: NOTHING_DUE };
  }

  // One run across the kinds: the stop counts them together.
  const run = newSendRun();
  const membership = await sendReminderKind("membership", await sources.membership(now), membershipReminderMail, run);
  const cardExpiry = await sendReminderKind("card-expiry", await sources.cardExpiry(now), cardExpiryMail, run);
  const registration = await sendReminderKind("registration", await sources.registration(now), registrationReminderMail, run);
  const annualCheck = await sendReminderKind("annual-check", await sources.annualCheck(now), annualCheckMail, run);
  const fiveYearHeadsUp = await sendReminderKind("five-year-heads-up", await sources.fiveYearHeadsUp(now), headsUpMail, run);
  await tellStaffOfRefused(run);
  await tellStaffOfUnconfirmed();

  return { emailLive: true, membership, cardExpiry, registration, annualCheck, fiveYearHeadsUp, ...(run.stopped ? { stopped: true as const } : {}) };
}

/**
 * The daily job's run, for the queue: the counts in one line, or null while
 * email is off. Throws when the run gave up, so the job ends `failed` and
 * monitor-daily's nightly-jobs check pages; the queue has no retry (jobs.ts).
 */
export async function runRenewalReminderJob(now: Date = new Date()): Promise<string | null> {
  const r = await runRenewalReminders(now);
  if (!r.emailLive) return null;
  const line = [
    describeKind("membership", r.membership),
    describeKind("card-expiry", r.cardExpiry),
    describeKind("registration", r.registration),
    describeKind("annual-check", r.annualCheck),
    describeKind("five-year-heads-up", r.fiveYearHeadsUp),
  ].join(" · ");
  console.log(`[renewal-reminders] ${line}`);
  if (r.stopped) throw new Error(`[renewal-reminders] stopped early, SES not answering: ${line}`);
  return line;
}
