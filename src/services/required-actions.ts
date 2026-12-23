import { eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { memberOnboarding, membershipTiers, memberships } from "../db/schema/index.js";
import { tierIsBillable } from "../lib/membership-tiers.js";
import { firstOnboardingStep, onboardingStepsFor, wizardStepHref } from "../lib/onboarding-steps.js";
import { dayMonth } from "../lib/format.js";
import { daysUntil, MEMBERSHIP_MANUAL_OFFSETS, membershipCadence, membershipCadenceOffsets } from "../lib/renewal-reminders.js";
import type { RenewalNotice, RenewalNoticeKind } from "../lib/renewal-notice.js";
import type { RequiredAction, RequiredActionKind } from "../lib/required-actions.js";
import { MEMBERSHIP_GRACE_DAYS } from "./lapse-memberships.js";
import { getWizardState, hasConfirmedThisCycle, renewalCycleEnd, wizardShapeFor } from "./member-wizard.js";
import { currentMembershipFirst } from "./membership-check.js";
import { shouldPromptOnboarding } from "./onboarding.js";
import type { Actor } from "./authz.js";

/**
 * WHAT THIS MEMBER MUST DO BEFORE ANYTHING ELSE: the one function the
 * middleware asks, and the only place the order lives.
 *
 * The shape is general: a sign-in puts a member in front of the thing they owe
 * the Society, and then hands them back what they came for. The cut-over
 * welcome is its one user today; "accept the updated terms" would be one entry
 * in the list below.
 *
 * 🛑 THE LIST IS ORDERED AND THE FIRST UNMET ENTRY WINS. Not "all of them at
 * once": a member with two things outstanding gets one screen, finishes it, and
 * is asked about the next on their way back. Stacking them would mean a member
 * who abandons the second is recorded as having refused the first.
 */

type Interrupt = {
  kind: RequiredActionKind;
  /** Is this one unmet? Cheap first — this runs on every page a member opens. */
  due: (actor: Actor, memberId: string, now: Date) => Promise<boolean>;
  /** Where to send them. Only asked once `due` has said yes, because building
   *  the URL is the expensive half (it resolves which steps they walk). */
  url: (actor: Actor, memberId: string, now: Date) => Promise<string>;
};

/**
 * THE ORDERED LIST.
 *
 * 1. **The cut-over welcome.** A member who ignored the one email for a month
 *    and then signed in some other way is still asked. It catches the people
 *    who were actually invited and moved across and nobody else: see
 *    `owesCutOverWelcome`, which is stricter than `shouldPromptOnboarding` for
 *    a reason worth reading. It also honours `dismissed_at`, the welcome flow's
 *    own "stop asking", not a bypass added here.
 *
 *    🛑 NOTHING SETS `dismissed_at`: its only writer, `dismissOnboarding`, is
 *    uncalled on purpose, so the honouring is a door with no handle rather than
 *    an escape hatch anybody has. The way out of the cut-over journey is to WALK
 *    it (every step is skippable and it takes under a minute), and the office
 *    has no way to release somebody who will not. That is a decision, not one
 *    this file may take.
 *
 * The annual round is NOT on it. A member
 * whose renewal is due reaches every page, with a banner across the top
 * (`renewalNoticeFor` below, lib/renewal-notice.ts).
 */
const INTERRUPTS: readonly Interrupt[] = [
  {
    kind: "welcome",
    due: (_actor, memberId) => owesCutOverWelcome(memberId),
    url: async (actor, memberId, now) => {
      // Resume where they stopped, exactly as `/renew` does — and onto a step
      // they still walk, because a resume point saved before an answer changed
      // their shape must not send them to a step that no longer exists for them.
      const shape = await wizardShapeFor(actor, "welcome", now);
      const state = await getWizardState(memberId, "welcome", now);
      const resume = state?.step && onboardingStepsFor(shape).some((s) => s.key === state.step) ? state.step : firstOnboardingStep(shape);
      return wizardStepHref("welcome", resume);
    },
  },
];

export async function requiredActionFor(actor: Actor, now: Date = new Date()): Promise<RequiredAction | null> {
  const memberId = actor?.id;
  if (!memberId) return null;
  for (const interrupt of INTERRUPTS) {
    if (await interrupt.due(actor, memberId, now)) {
      return { kind: interrupt.kind, url: await interrupt.url(actor, memberId, now) };
    }
  }
  return null;
}

/**
 * Does this member still owe the CUT-OVER journey?
 *
 * 🛑 `shouldPromptOnboarding` ALONE IS NOT ENOUGH. That predicate is "a
 * `member_onboarding` row exists, not finished, not dismissed", and the row is
 * created by MERELY OPENING A WIZARD PAGE (`markWizardStarted`). Alone, it would
 * give a member who once followed a link to `/welcome/step/details` out of
 * curiosity a permanent obligation to walk the cut-over journey, and the funnel
 * would hold them on it on every page.
 *
 * The honest question is whether this member was MOVED ACROSS, and the row
 * already records it three ways: `invited_at` and `email_sent_at` are stamped by
 * the send (`claimWelcome`), `password_set_at` when a welcome token is consumed
 * (`markPasswordSet`). Nobody in the real cohort lacks all three: the send
 * writes two of them before the member does anything, and the office's manual
 * link writes the third.
 */
async function owesCutOverWelcome(memberId: string): Promise<boolean> {
  if (!(await shouldPromptOnboarding(memberId))) return false;
  const [row] = await db
    .select({ invitedAt: memberOnboarding.invitedAt, emailSentAt: memberOnboarding.emailSentAt, passwordSetAt: memberOnboarding.passwordSetAt })
    .from(memberOnboarding)
    .where(eq(memberOnboarding.memberId, memberId))
    .limit(1);
  return Boolean(row && (row.invitedAt || row.emailSentAt || row.passwordSetAt));
}

/**
 * Is this member's renewal due, and unconfirmed?
 *
 * 🛑 THE SAME WINDOW AS THE REMINDER EMAILS, SO THE TWO AGREE. The offsets are
 * `lib/renewal-reminders.ts`'s own and the choice between them is
 * `collectDueMembershipReminders`' own (`membershipCadence`): a free year with
 * nothing to charge opens two months out, a membership a subscription will
 * charge a fortnight, everybody else a month. A banner with a window of
 * its own would show in a week when no email had mentioned it, or leave one who
 * had just been written to able to sign in and see nothing. `getStudentCheck` reads the window the same way
 * (`daysLeft <= Math.max(...offsets)`), for the same reason and against the same
 * lists.
 *
 * 🛑 AND OVERDUE COUNTS. `dueOffset` answers null once the date has passed,
 * because a reminder counting down to a date that has gone is nonsense; the
 * banner is the opposite case. A member inside the grace window has the most
 * pressing version of exactly this errand, and the wizard's payment step draws
 * them "Renew now" rather than the card ask.
 *
 * 🛑 THE SKIPS ARE THE REMINDER'S SKIPS, one for one. Somebody cancelling at
 * period end has chosen to leave; somebody whose renewal is waiting on their
 * bank has one errand and it is not this; an auto-renewer whose card is failing
 * belongs to the failed-payment flow. Each of those members would otherwise be
 * shown a renewal notice that contradicts the thing they were actually told.
 */
export async function renewalIsDue(memberId: string, now: Date = new Date()): Promise<boolean> {
  return (await renewalNoticeFor(memberId, now)) !== null;
}

/**
 * `renewalIsDue`, with WHICH kind of due it is and the date: what the banner
 * and the journey's opening lines say (lib/renewal-notice.ts). Null when
 * nothing is due.
 */
export async function renewalNoticeFor(memberId: string, now: Date = new Date()): Promise<RenewalNotice | null> {
  const [ms] = await db
    .select({
      status: memberships.status,
      renewalType: memberships.renewalType,
      stripeSubscriptionId: memberships.stripeSubscriptionId,
      currentPeriodEnd: memberships.currentPeriodEnd,
      introductoryUntil: memberships.introductoryUntil,
      cancelAt: memberships.cancelAt,
      paymentFailedAt: memberships.paymentFailedAt,
      paymentActionRequiredAt: memberships.paymentActionRequiredAt,
      billingInterval: membershipTiers.billingInterval,
      pricePennies: membershipTiers.pricePennies,
    })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(eq(memberships.memberId, memberId))
    .orderBy(currentMembershipFirst(now))
    .limit(1);

  // No membership, a pending join, a lapsed or cancelled one: there is no open
  // cycle to confirm. A former member is offered Rejoin on their account page,
  // which is a different errand and already exists.
  if (!ms || ms.status !== "active") return null;
  if (ms.cancelAt) return null;
  if (ms.paymentActionRequiredAt) return null;
  if (ms.renewalType === "auto" && ms.paymentFailedAt) return null;

  // The date the annual round is asking about — a renewal for a billed member,
  // the anniversary of joining for a life member (lib/renewal-cycle.ts).
  const cycleEnd = await renewalCycleEnd(memberId, now);
  if (!cycleEnd) return null;

  // 🛑 A LIFE MEMBER HAS NO COUNTDOWN, SO THERE IS NO "SOON" TO BE INSIDE OF.
  // Money runs out on `current_period_end` for everybody else, and the notice
  // opens the same distance ahead of it as the reminder emails do. A life member
  // is billed for nothing and nothing expires, so the anniversary is not a
  // deadline: it is the moment this year's cycle OPENS, and a countdown to it is
  // the wrong question. `lifeCycleEnd` rolls forward to the NEXT anniversary once
  // this year's has passed, so a countdown would read a member already into
  // their cycle as most of a year away, and show the notice in the month BEFORE the
  // cycle they would then be asked to confirm.
  //
  // 🛑 `lifeCycleEnd` MUST NOT BE "FIXED" TO RETURN THE PAST ANNIVERSARY. Its
  // forward roll is what makes `confirmedThisCycle` work: that predicate looks
  // back 365 days from `cycleEnd`, and a member confirms AFTER their anniversary,
  // so with a past-dated cycle end the confirmation would still fall inside the
  // following cycle's window and the member would be skipped a year later.
  //
  // So: their cycle is open, and it stays open until they confirm it. The
  // banner shows until then, and once they finish, `hasConfirmedThisCycle` is true until the next anniversary
  // opens the next one.
  if (!tierIsBillable(ms)) return (await hasConfirmedThisCycle(memberId, now)) ? null : { kind: "life", date: null };

  if (daysUntil(cycleEnd.getTime(), now.getTime()) > Math.max(...renewalOffsetsFor(ms))) return null;
  if (await hasConfirmedThisCycle(memberId, now)) return null;
  const kind = noticeKind(ms, cycleEnd, now);
  if (kind === "overdue") {
    // The day the daily lapse job ends it: its own end date plus the grace.
    const endsAt = ms.currentPeriodEnd ?? cycleEnd;
    return { kind, date: dayMonth(cycleEnd), endsOn: dayMonth(new Date(endsAt.getTime() + MEMBERSHIP_GRACE_DAYS * 86_400_000)) };
  }
  return { kind, date: dayMonth(cycleEnd) };
}

/** Which of the reminder emails this member is on, as the banner's kind: the
 *  same choice `renewalOffsetsFor` makes, with a passed date named apart. */
function noticeKind(
  ms: Parameters<typeof renewalOffsetsFor>[0],
  cycleEnd: Date,
  now: Date,
): RenewalNoticeKind {
  if (cycleEnd.getTime() < now.getTime()) return "overdue";
  if (!ms.currentPeriodEnd) return "manual";
  return membershipCadence({
    introductoryUntil: ms.introductoryUntil,
    currentPeriodEnd: ms.currentPeriodEnd,
    hasSubscription: ms.stripeSubscriptionId != null,
    renewalType: ms.renewalType,
  });
}

/**
 * Which reminder cadence this membership is on, and therefore how far ahead
 * the notice opens.
 *
 * 🛑 A LIFE MEMBER NEVER REACHES THIS. `renewalIsDue` returns above it for an
 * unbillable tier, because a countdown is the wrong shape of question for a
 * member with nothing to count down to; see the note there. The unbillable
 * branch is kept below so this function is total for any membership handed to
 * it, and because it is what the free-year and auto cases are read against.
 */
function renewalOffsetsFor(ms: {
  renewalType: string;
  stripeSubscriptionId: string | null;
  currentPeriodEnd: Date | null;
  introductoryUntil: Date | null;
  billingInterval: string | null;
  pricePennies: number;
}): readonly number[] {
  if (!tierIsBillable(ms) || !ms.currentPeriodEnd) return MEMBERSHIP_MANUAL_OFFSETS;
  // The reminder job's own choice (`membershipCadence`): what will collect, so
  // an `auto` row with no subscription opens a month out like a manual renewer,
  // and a free year with a card added a fortnight out like an auto-renewer.
  return membershipCadenceOffsets(
    membershipCadence({
      introductoryUntil: ms.introductoryUntil,
      currentPeriodEnd: ms.currentPeriodEnd,
      hasSubscription: ms.stripeSubscriptionId != null,
      renewalType: ms.renewalType,
    }),
  );
}
