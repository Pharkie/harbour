import { and, desc, eq, isNotNull, sql } from "drizzle-orm";

import { cardsOpenAtLaunch } from "./stripe-client.js";
import { db } from "../db/client.js";
import { memberOnboarding, memberRenewalChecks, members, membershipTiers, memberships } from "../db/schema/index.js";
import { EQUALITY_PAGE_TITLE } from "../lib/equality-monitoring.js";
import { seesInPerson } from "../lib/member-options.js";
import { tierIsBillable } from "../lib/membership-tiers.js";
import {
  firstOnboardingStep,
  isOnboardingStep,
  nextWalkableStep,
  onboardingStepsFor,
  onboardingStepTitle,
  ONBOARDING_STEPS,
  previousOnboardingStep,
  wizardStepHref,
  type OnboardingStepKey,
  type WizardMode,
  type WizardShape,
} from "../lib/onboarding-steps.js";
import { confirmedThisCycle, lifeCycleEnd, toCycleKey } from "../lib/renewal-cycle.js";
import { ALL_REQUIRED_DETAIL_FIELDS, missingDetailsMessage, missingRequiredDetails } from "../lib/required-details.js";
import { canListInDirectory } from "../lib/work-locations.js";
import { getOwnProfile, updateOwnProfile } from "./account.js";
import { mayListInDirectory } from "./directory-eligibility.js";
import { shouldAskEquality } from "./equality-monitoring.js";
import { currentMembershipFirst } from "./membership-check.js";
import { directoryPlacement } from "./work-locations.js";
import type { Actor } from "./authz.js";
import {
  claimOwnCardSetup,
  getStudentCheck,
  ownCardCaptureAvailable,
  ownCardPrompt,
  ownRenewalFacts,
  ownRenewalPrompt,
  ownStudentAnswer,
  type CardPrompt,
  type RenewalPrompt,
  type SavedCard,
  type StudentAnswer,
  type StudentCheck,
} from "./membership.js";

/**
 * The mode-aware half of the member wizard: one wizard, two modes, the cut-over
 * (`welcome`) and the annual round (`renew`).
 *
 * Everything in here answers a question the two modes ask differently and the
 * pages must not answer for themselves:
 *
 * - WHICH steps this member walks (`wizardShapeFor`)
 * - WHERE they got to, and whether they finished (`getWizardState` and friends,
 *   which read `member_onboarding` in the cut-over and `member_renewal_checks`
 *   in the annual round)
 * - WHICH cycle the annual round is asking about (`renewalCycleEnd`)
 *
 * Every page and route asks these functions rather than deriving the flags
 * itself, so the two modes cannot disagree about the same member.
 */

/** Where the wizard's state lives for a mode, plus the cycle it belongs to. */
export type WizardState = {
  /** The resume point, or null if they have not started. */
  step: OnboardingStepKey | null;
  completedAt: Date | null;
  /** What they ANSWERED about the directory. Null until the listing step asks. */
  wantsListing: boolean | null;
  /** The annual round only: which cycle this state is about. Null in the
   *  cut-over, which happens once and belongs to no year. */
  cycleEnd: Date | null;
};

/**
 * The renewal date the annual round is asking this member about.
 *
 * Billed members own their `current_period_end`. A life member owns the
 * anniversary of `started_at` instead — see lib/renewal-cycle.ts for why they
 * get a date at all.
 */
export async function renewalCycleEnd(memberId: string, now: Date = new Date()): Promise<Date | null> {
  const [ms] = await db
    .select({
      currentPeriodEnd: memberships.currentPeriodEnd,
      startedAt: memberships.startedAt,
      billingInterval: membershipTiers.billingInterval,
      pricePennies: membershipTiers.pricePennies,
    })
    .from(memberships)
    .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(eq(memberships.memberId, memberId))
    .orderBy(currentMembershipFirst(now))
    .limit(1);
  if (!ms) return null;
  if (!tierIsBillable({ billingInterval: ms.billingInterval, pricePennies: ms.pricePennies })) {
    return lifeCycleEnd(ms.startedAt, now);
  }
  // A billed member with no period end has nothing to be dated off: better no
  // cycle than a guessed one, which would be a date the member does not own.
  return ms.currentPeriodEnd;
}

/** The member's row for the cycle that is currently open, creating nothing. */
async function currentRenewalRow(memberId: string, now: Date): Promise<{ step: string | null; completedAt: Date | null; wantsListing: boolean | null; cycleEnd: Date } | null> {
  const cycleEnd = await renewalCycleEnd(memberId, now);
  if (!cycleEnd) return null;
  const [row] = await db
    .select({ step: memberRenewalChecks.step, completedAt: memberRenewalChecks.completedAt, wantsListing: memberRenewalChecks.wantsListing })
    .from(memberRenewalChecks)
    .where(and(eq(memberRenewalChecks.memberId, memberId), eq(memberRenewalChecks.cycleEnd, toCycleKey(cycleEnd))))
    .limit(1);
  return { step: row?.step ?? null, completedAt: row?.completedAt ?? null, wantsListing: row?.wantsListing ?? null, cycleEnd };
}

/** Where this member got to, in this mode. */
export async function getWizardState(memberId: string, mode: WizardMode, now: Date = new Date()): Promise<WizardState | null> {
  if (mode === "welcome") {
    const [row] = await db.select().from(memberOnboarding).where(eq(memberOnboarding.memberId, memberId)).limit(1);
    if (!row) return null;
    const step = row.step ?? undefined;
    return { step: isOnboardingStep(step) ? step : null, completedAt: row.completedAt, wantsListing: row.wantsListing, cycleEnd: null };
  }
  const row = await currentRenewalRow(memberId, now);
  if (!row) return null;
  const step = row.step ?? undefined;
  return { step: isOnboardingStep(step) ? step : null, completedAt: row.completedAt, wantsListing: row.wantsListing, cycleEnd: row.cycleEnd };
}

/**
 * The member has opened this journey: enough to give the round a row and a
 * `started_at`, and NOTHING about how far they have got.
 *
 * 🛑 Visiting is not progress. The rail navigates freely, so recording the step
 * on a visit would resume a member at a step they only looked at, with the
 * steps they never filled in behind them. The save routes record progress
 * through `setWizardStep`.
 *
 * "Started" means opened, which is what the office's own number counts
 * (`renewalCheckProgress`) and what the funnel's cut-over stamp is checked
 * against.
 */
export async function markWizardStarted(memberId: string, mode: WizardMode, now: Date = new Date()): Promise<void> {
  if (mode === "welcome") {
    await db.insert(memberOnboarding).values({ memberId }).onConflictDoNothing({ target: memberOnboarding.memberId });
    return;
  }
  const cycleEnd = await renewalCycleEnd(memberId, now);
  if (!cycleEnd) return;
  await db
    .insert(memberRenewalChecks)
    .values({ memberId, cycleEnd: toCycleKey(cycleEnd), startedAt: now })
    .onConflictDoNothing({ target: [memberRenewalChecks.memberId, memberRenewalChecks.cycleEnd] });
}

/**
 * Record the step SAVED, so an abandoned wizard resumes where the member's work
 * actually got to.
 *
 * 🛑 Called by the save routes, never by a page render: see `markWizardStarted`
 * for what a visit does. Each step's POST names its own step here once its write
 * has succeeded, so the recorded point is a claim about what the Society holds
 * rather than about which URL the member was last looking at.
 *
 * 🛑 The annual round's upsert must not move `started_at` or clear
 * `completed_at`. Saving a step is not starting the year again: a member who
 * finished in March and changes one answer in April would otherwise have an
 * unfinished cycle, and the reminder that reads this table would write to them
 * about something they had done.
 */
export async function setWizardStep(memberId: string, mode: WizardMode, step: OnboardingStepKey, now: Date = new Date()): Promise<void> {
  const recorded = await furthestStep(memberId, mode, step, now);
  if (mode === "welcome") {
    await db
      .insert(memberOnboarding)
      .values({ memberId, step: recorded })
      .onConflictDoUpdate({ target: memberOnboarding.memberId, set: { step: recorded } });
    return;
  }
  const cycleEnd = await renewalCycleEnd(memberId, now);
  if (!cycleEnd) return;
  await db
    .insert(memberRenewalChecks)
    .values({ memberId, cycleEnd: toCycleKey(cycleEnd), step: recorded, startedAt: now })
    .onConflictDoUpdate({ target: [memberRenewalChecks.memberId, memberRenewalChecks.cycleEnd], set: { step: recorded } });
}

/**
 * The further along of "where they have been" and "where they are now".
 *
 * 🛑 The resume point only moves forward. The rail navigates in both
 * directions, so a member who steps back to correct their details and saves
 * must not overwrite a later resume point with an earlier one.
 *
 * Compared on the CANONICAL list, not on this member's own: their shape can
 * change mid-journey (answering the training question moves their tier, saying
 * no to a listing drops two steps), so the list a stored key was recorded
 * against is not always the list it is being compared in. Canonical order is the
 * one thing both readings share. A stored key that is no longer a step reads as
 * null (`getWizardState`) and loses, which is the safe direction: the member is
 * recorded where they actually are.
 */
async function furthestStep(memberId: string, mode: WizardMode, step: OnboardingStepKey, now: Date): Promise<OnboardingStepKey> {
  const state = await getWizardState(memberId, mode, now);
  const seen = state?.step;
  if (!seen) return step;
  const rank = (k: OnboardingStepKey): number => ONBOARDING_STEPS.findIndex((s) => s.key === k);
  return rank(seen) > rank(step) ? seen : step;
}

/** Their answer to the Find a therapist question, for this mode's cycle. */
export async function setWizardWantsListing(memberId: string, mode: WizardMode, wants: boolean, now: Date = new Date()): Promise<void> {
  if (mode === "welcome") {
    await db
      .insert(memberOnboarding)
      .values({ memberId, wantsListing: wants })
      .onConflictDoUpdate({ target: memberOnboarding.memberId, set: { wantsListing: wants } });
    return;
  }
  const cycleEnd = await renewalCycleEnd(memberId, now);
  if (!cycleEnd) return;
  await db
    .insert(memberRenewalChecks)
    .values({ memberId, cycleEnd: toCycleKey(cycleEnd), wantsListing: wants, startedAt: now })
    .onConflictDoUpdate({ target: [memberRenewalChecks.memberId, memberRenewalChecks.cycleEnd], set: { wantsListing: wants } });
}

/**
 * They reached the end. In the annual round this is the row the office reads to
 * see who has confirmed, and the reminder reads to know not to ask again.
 *
 * 🛑 `completed_at` is the FIRST time, not the latest (`coalesce`). A stale tab,
 * a double-click, or a revisit to `/renew/step/done` that presses Submit again
 * all reach this. The date is evidence of when they confirmed, and
 * `confirmedThisCycle` reads it against a cycle window.
 */
export async function completeWizard(memberId: string, mode: WizardMode, now: Date = new Date()): Promise<void> {
  if (mode === "welcome") {
    await db
      .insert(memberOnboarding)
      .values({ memberId, step: "done", completedAt: now })
      .onConflictDoUpdate({
        target: memberOnboarding.memberId,
        set: { step: "done", completedAt: sql`coalesce(${memberOnboarding.completedAt}, ${now.toISOString()}::timestamptz)` },
      });
    return;
  }
  const cycleEnd = await renewalCycleEnd(memberId, now);
  if (!cycleEnd) return;
  await db
    .insert(memberRenewalChecks)
    .values({ memberId, cycleEnd: toCycleKey(cycleEnd), step: "done", completedAt: now, startedAt: now })
    .onConflictDoUpdate({
      target: [memberRenewalChecks.memberId, memberRenewalChecks.cycleEnd],
      set: { step: "done", completedAt: sql`coalesce(${memberRenewalChecks.completedAt}, ${now.toISOString()}::timestamptz)` },
    });
}

/**
 * Has this member already confirmed the open cycle?
 *
 * What the reminder must ask before writing to anybody, and what `/renew` asks
 * before walking a member through a journey they finished last week. Answered
 * on the date window rather than on the row's key — see `confirmedThisCycle`.
 */
export async function hasConfirmedThisCycle(memberId: string, now: Date = new Date()): Promise<boolean> {
  const cycleEnd = await renewalCycleEnd(memberId, now);
  if (!cycleEnd) return false;
  const [row] = await db
    .select({ completedAt: memberRenewalChecks.completedAt })
    .from(memberRenewalChecks)
    .where(and(eq(memberRenewalChecks.memberId, memberId), isNotNull(memberRenewalChecks.completedAt)))
    .orderBy(desc(memberRenewalChecks.cycleEnd))
    .limit(1);
  return confirmedThisCycle({ completedAt: row?.completedAt ?? null, cycleEnd, now });
}

/**
 * WHO walks WHICH steps: the one derivation, asked by the pages, the rail and
 * every form's redirect.
 *
 * The two modes differ in exactly one flag, and it is the payment step:
 *
 * - **Cut-over**: `showsPayment` is "this membership has nothing behind it to
 *   renew with" (`ownCardPrompt().needed`). A member who already has a card is
 *   stepped over it, because there is nothing to ask them.
 * - **Annual**: `showsPayment` is "this member is billed at all": true for
 *   everybody except a life member. An auto-renewer WITH a card sees it, and
 *   seeing it is the point: the step states what is about to be taken and from
 *   which card, a confirmation rather than a purchase. A member whose year
 *   renews silently and wrongly is the case this exists to prevent.
 *
 * Where the step sits is not this service's question: `showsPayment` decides
 * existence and `orderedSteps` decides position.
 *
 * The shape also carries `surveyDue`, which is not a step at all but the
 * membership survey's rail entry; see `WizardShape` for why it travels here.
 */
export async function wizardShapeFor(actor: Actor, mode: WizardMode, now: Date = new Date()): Promise<WizardShape> {
  const memberId = actor?.id;
  if (!memberId) return { mode };

  // `shouldAskEquality` is asked on every step, because the survey has a rail
  // entry on every step (`surveyDue` in lib/onboarding-steps.ts). In this
  // `Promise.all` it costs no wall clock, and `resolveWizardStep` reads the
  // answer off the shape rather than repeating the query, so the page and the
  // rail cannot come to different conclusions about the same member.
  const [state, mayList, studentCheck, surveyDue, ms] = await Promise.all([
    getWizardState(memberId, mode, now),
    mayListInDirectory(memberId),
    getStudentCheck(actor, now),
    shouldAskEquality(memberId, now),
    db
      .select({
        directoryOptIn: members.directoryOptIn,
        // The in-person/online answer, which decides whether `listing-where` exists
        // at all: see `onlyIfSeesInPerson` in lib/onboarding-steps.ts.
        settings: members.settings,
        billingInterval: membershipTiers.billingInterval,
        pricePennies: membershipTiers.pricePennies,
        studentCheckAnsweredAt: memberships.studentCheckAnsweredAt,
        currentPeriodEnd: memberships.currentPeriodEnd,
      })
      .from(memberships)
      .innerJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
      .innerJoin(members, eq(members.id, memberships.memberId))
      .where(eq(memberships.memberId, memberId))
      .orderBy(currentMembershipFirst(now))
      .limit(1)
      .then((rows) => rows[0] ?? null),
  ]);

  // 🛑 THEIR ANSWER, NOT `directory_opt_in`. The opt-in is refused while a
  // member has nowhere to be found, which is the normal state at the listing
  // question: the step that asks where they work comes after. Gating on the
  // opt-in would bounce a willing member past the pages that make them listable.
  const listed = state?.wantsListing ?? ms?.directoryOptIn ?? false;

  // The cut-over's payment step is `needed`: "will anything collect this
  // membership?". The annual round's exists for a wider set, because an
  // auto-renewer with a card walks it to see what is about to be taken.
  const prompt = await ownCardPrompt(memberId, now);
  const showsPayment = mode === "renew" ? Boolean(ms && tierIsBillable(ms)) : prompt.needed;

  // 🛑 The payment step leads for everybody who has one, unconditionally
  // (`orderedSteps` in lib/onboarding-steps.ts), so this service computes no
  // ordering flag. `wizardCompleteness` still refuses the Submit to a member
  // nothing will collect (`prompt.needed`).
  //
  // In the annual round the step keeps its place and number whatever the member
  // does to their card. In the CUT-OVER the step leaves their shape once a card
  // is saved (see `card` in lib/onboarding-steps.ts); the settling render is safe
  // because `resolveWizardStep` reads this shape BEFORE `claimOwnCardSetup`
  // writes the card.

  // 🛑 `getStudentCheck(...).applicable`, NOT `needsStudentCheck`; the two are
  // different questions.
  //
  // `needsStudentCheck` (lib/renewal-reminders.ts) asks only "have they answered
  // for this cycle?" and is what the REMINDER reads, because an email has its
  // own cadence for deciding when to write. `applicable` adds the window
  // `answerStudentCheck` enforces: it refuses an answer to a question that is not
  // yet due (services/membership.ts, `if (!current.applicable)`). Gating the step
  // on the looser predicate would render a form whose save then refuses.
  //
  // 🛑 And the step stays in the rail once answered, which `applicable` alone
  // does not do. Answering "I have finished" moves the member onto a tier whose
  // `asks_still_training` is false, so `applicable` turns false on the next page
  // and the rail would shift under a member who had just pressed a button. The
  // rule is "was this member asked this question this cycle?", which survives
  // the answer changing their tier. Same window idiom as `needsStudentCheck` and
  // `confirmedThisCycle`: an answer older than the cycle belongs to last year's
  // question.
  const answeredThisCycle = confirmedThisCycle({
    completedAt: ms?.studentCheckAnsweredAt ?? null,
    cycleEnd: ms?.currentPeriodEnd ?? null,
    now,
  });

  // 🛑 THROUGH `seesInPerson`, NOT `settings.includes("In person")`. An empty
  // array means the question has never been put, and a bare `includes` reads
  // that as "no", which would take the addresses step away from every member who
  // has not answered. The vocabulary owns that default; see lib/member-options.ts.
  return {
    mode,
    listed,
    mayList,
    showsPayment,
    surveyDue,
    studentCheckDue: studentCheck.applicable || answeredThisCycle,
    seesInPerson: seesInPerson(ms?.settings),
  };
}

/**
 * Where a step's form sends the member next: the one line every wizard POST
 * ends on, so no route derives the shape for itself.
 *
 * `overrides` is for the one thing a route knows that the database does not yet:
 * the listing step has just been posted an answer it is about to act on, and
 * reading `wants_listing` back would race its own write.
 */
export async function nextWizardHref(
  actor: Actor,
  mode: WizardMode,
  from: OnboardingStepKey,
  overrides: Partial<WizardShape> = {},
  now: Date = new Date(),
): Promise<string> {
  const shape = { ...(await wizardShapeFor(actor, mode, now)), ...overrides };
  // `nextWalkableStep`, not `nextOnboardingStep`: a form can post from a step
  // the member's CURRENT shape no longer contains — the training step is the
  // standing case, because answering it can move their tier and rebuild the
  // shape underneath them — and "what follows a step you are not on?" has no
  // answer in their own list.
  return wizardStepHref(mode, nextWalkableStep(from, shape));
}

/** Where a member with no resume point starts, in this mode. */
export function wizardEntryStep(shape: WizardShape): OnboardingStepKey {
  return firstOnboardingStep(shape);
}

/**
 * Everything one step of the wizard needs, or where to send the member instead.
 *
 * One resolver for both modes, so `/welcome/step/[step].astro` and
 * `/renew/step/[step].astro` stay thin and cannot drift: authenticate, call
 * this, obey it.
 *
 * Astro components cannot redirect, which is why this returns the decision
 * rather than doing it: the page owns `Astro.redirect`, this owns why.
 */
export type WizardResolution =
  | { kind: "redirect"; to: string; status: 302 | 303 | 307 }
  | {
      kind: "render";
      shape: WizardShape;
      step: OnboardingStepKey;
      title: string;
      /** The card step's whole surface — see StepCard.astro's props. */
      card: {
        prompt: CardPrompt;
        failed: boolean;
        limited: boolean;
        renewalFailed: boolean;
        saved: SavedCard | null;
        renewed: SavedCard | null;
      };
      /**
       * The ANNUAL payment step's facts — what is about to be taken, and from
       * which card. Null in the cut-over, whose payment step is an ask rather
       * than a confirmation, and null for an OVERDUE member in either mode:
       * their year has run out, so they owe money today and get the ask too.
       */
      renewal: RenewalPrompt | null;
      /** The still-training step's question and its options. */
      studentCheck: StudentCheck;
      /** What they already answered, for a revisit after the move has happened
       *  — `getStudentCheck` is empty by then, deliberately. */
      studentAnswer: StudentAnswer | null;
      /**
       * The next step in this member's journey. Three branches draw it as a
       * "Continue" link (a saved card, a confirmed renewal, and a training question
       * the member's tier does not ask), each with somewhere to go and nothing to
       * save. Every other step reaches the next one through its own save route
       * (`nextWizardHref`).
       */
      nextHref: string;
      /**
       * Where "Back" goes, or null where there is nothing behind.
       *
       * 🛑 The step before is read from this member's OWN list, so Back cannot land
       * on a step they do not walk: a life member pressing Back from "Confirm your
       * email preferences" goes to their details, not to a payment step they never
       * had. Null makes the control absent rather than pointing at the wizard's
       * first page from the wizard's first page.
       *
       * 🛑 Null on a recorded finish too: there is nothing to go back for once the
       * round is confirmed, and a Back link there makes a finished journey look
       * unfinished. The rail is still the navigation.
       *
       * The shell draws it, not the step: `WizardBody` hands it straight to
       * `OnboardingShell`.
       */
      backHref: string | null;
      saved: boolean;
      /**
       * Whether THIS journey's confirmation is recorded: the cut-over row, or the
       * annual row for the cycle the member is standing in.
       *
       * It changes the heading and the rail, not just the last step's body, so it is
       * carried on every step: a member who submits and then goes back to fix one
       * answer must still see, from wherever they are, that the round is recorded.
       * `completedAt` is the same fact with a time on it.
       */
      completed: boolean;
      /**
       * Whether this render is the EQUALITY MONITORING page, the one that stands
       * between the Submit and the confirmation.
       *
       * The survey is a page before the ending, not a panel on it: one press of
       * Submit records the round, what comes back is the survey under its own
       * heading (no tick, no "Renewal complete"), and the confirmation is what comes
       * back from Send or Skip. A member who has already answered or skipped this
       * cycle goes straight to the confirmation.
       *
       * Decided here rather than inside `StepDone` because it sets the page's
       * HEADING, and a component cannot choose the title of the page it is inside.
       */
      askEquality: boolean;
      error: string | null;
      /**
       * The fields a refusal is ABOUT, when it is about fields — `details_required`
       * is the only one so far. A refusal that names them beats one that says
       * "check the fields", which is the message that makes somebody re-read a
       * form they have already read.
       */
      errorFields: string[];
      completedAt: Date | null;
      /**
       * What is still outstanding across the WHOLE journey, computed on the last
       * step only, because it is the only step that acts on it.
       *
       * Drawn before the button is pressed, as links to the steps that close them,
       * so a member can fix a gap without first being refused. The route re-checks
       * anyway: a member with a stale tab must not be able to post their way past it.
       *
       * 🛑 The Submit itself is always drawn (`StepDone`): a press over an open gap
       * lands on `?error=incomplete` with the list redrawn, and records nothing.
       */
      gaps: WizardGap[];
    };

export async function resolveWizardStep(input: {
  actor: Actor;
  mode: WizardMode;
  step: OnboardingStepKey;
  url: URL;
  now?: Date;
}): Promise<WizardResolution> {
  const { actor, mode, step, url } = input;
  const now = input.now ?? new Date();
  const memberId = actor?.id;
  if (!memberId) return { kind: "redirect", to: `/sign-in?next=${wizardStepHref(mode, step)}`, status: 303 };

  // 🛑 The visit gives the round a row and nothing else. The save routes record
  // the step; see `markWizardStarted`.
  await markWizardStarted(memberId, mode, now);
  const shape = await wizardShapeFor(actor, mode, now);
  const state = await getWizardState(memberId, mode, now);

  // 🛑 A STEP THIS MEMBER DOES NOT WALK IS A REDIRECT, NOT A 404. They may have
  // reached it from a rail they saw before answering something, from a
  // bookmark, or by editing the URL. `onboardingStepsFor` is the one authority
  // on who walks what, so asking it rather than re-testing each flag by hand
  // means the page and the rail cannot disagree about whether a step exists.
  const walks = onboardingStepsFor(shape).some((s) => s.key === step);

  const cardPrompt = await ownCardPrompt(memberId, now);
  const cards = url.searchParams.get("cards");

  // 🛑 SETTLED BEFORE THE `walks` REDIRECT BELOW READS IT, and that ordering is
  // the whole of why this sits here. A saved card makes `ownCardPrompt` answer
  // `needed: false`, so a member returning from Stripe in the CUT-OVER would be
  // bounced past the one screen able to tell them their card was saved — the
  // confirmation would exist and nobody would ever see it.
  const savedCard = step === "card" && cards === "saved" ? await claimOwnCardSetup(actor, url.searchParams.get("session_id") ?? "") : null;
  // The other way this step finishes: an overdue member came back from a
  // RENEWAL. No claim to make — a subscription Checkout settles through the
  // webhook — so this reads the row and states whichever halves are true of it.
  const renewedCard = step === "card" && cards === "renewed" ? await ownRenewalFacts(actor) : null;

  // 🛑 THE ONE SAVE THAT ARRIVES AS A GET. Everywhere else the resume point is
  // recorded by the step's own POST; the payment step's save happens at Stripe
  // and comes back as a redirect, so the return from a COMPLETED capture is where
  // it is recorded. A member who opened the step and pressed nothing, or who
  // cancelled at Stripe, has saved nothing and is not recorded as having reached
  // it.
  if (savedCard || renewedCard) await setWizardStep(memberId, mode, "card", now);

  if (!walks && !savedCard && !renewedCard) {
    return { kind: "redirect", to: wizardStepHref(mode, nextWalkableStep(step, shape)), status: 303 };
  }

  // 🛑 "Where you see clients in person" cannot be reached with no address on
  // file. The details step requires an address (lib/required-details.ts), so the
  // only way here without one is to have skipped it, and the step that collects
  // one is the honest answer; the banner says why.
  //
  // It is a bounce, not a lock: the rail still lists this step, nothing is
  // recorded, and the moment the address is saved the step opens. The
  // `!placeable` branch of `PlaceList` stays for the mounts that can still meet
  // it: a staff member looking at a migrated record, and a member's own account
  // page before they have been through this.
  if (step === "listing-where" && !(await directoryPlacement(memberId)).hasHomeLocation) {
    return { kind: "redirect", to: `${wizardStepHref(mode, "details")}?error=address_needed_first`, status: 303 };
  }

  const def = ONBOARDING_STEPS.find((s) => s.key === step)!;
  // 🛑 `nextWalkableStep`, NOT `nextOnboardingStep`. `nextOnboardingStep` answers
  // null for a step this member does not walk, and on the card step's success
  // return (`?cards=saved`, `?cards=renewed`) a saved card has just taken the
  // payment step out of the cut-over shape, so Continue would carry the member
  // past every remaining step. `card.ts` asks the same question from the route.
  const next = nextWalkableStep(step, shape);
  const previous = previousOnboardingStep(step, shape);
  const completed = Boolean(state?.completedAt);
  // Read off the SHAPE rather than asked here: the rail draws the survey's entry
  // on every step (`surveyDue`), and a second read of the same row could let the
  // rail promise a page the page then declines to draw.
  //
  // The two extra conditions are this page's alone: the survey stands between
  // the Submit and the confirmation, so it is drawn only on the finish step and
  // only once the round is recorded. See `askEquality` on the resolution above.
  const askEquality = step === "done" && completed && Boolean(shape.surveyDue);

  return {
    kind: "render",
    shape,
    step,
    // 🛑 The heading knows whether the journey is recorded; only the last step has
    // a second title, and every other step ignores the flag.
    //
    // 🛑 The survey's page has its own heading, which is not the step's. The round
    // is recorded by then, so `onboardingStepTitle` would answer "Renewal complete"
    // over a page of questions. The confirmation is one press further on.
    title: askEquality ? EQUALITY_PAGE_TITLE : onboardingStepTitle(def, mode, completed),
    card: {
      prompt: cardPrompt,
      failed: cards === "error",
      limited: cards === "limited",
      renewalFailed: cards === "renewal-error",
      saved: savedCard,
      renewed: renewedCard,
    },
    // 🛑 THE ASK BEATS THE CONFIRMATION WHEN MONEY IS OWED TODAY. `overdue` is
    // the shared predicate every surface reads (`isOverdueRenewal`), and a
    // member whose year has already run out is not confirming a future charge —
    // there is no future date to confirm. They get "Renew now", the same button
    // the account card and the cut-over step draw for them, so one person is
    // never offered two different things.
    renewal: mode === "renew" && step === "card" && !cardPrompt.overdue ? await ownRenewalPrompt(memberId, now) : null,
    studentCheck: await getStudentCheck(actor, now),
    studentAnswer: step === "training" ? await ownStudentAnswer(memberId) : null,
    nextHref: wizardStepHref(mode, next),
    backHref: previous && !(step === "done" && completed) ? wizardStepHref(mode, previous) : null,
    saved: url.searchParams.get("saved") === "1",
    completed,
    askEquality,
    error: url.searchParams.get("error"),
    // Narrowed against the real field names on the way out, so a hand-edited
    // query string cannot put arbitrary text into the banner.
    errorFields: (url.searchParams.get("missing") ?? "").split(",").filter((f) => (ALL_REQUIRED_DETAIL_FIELDS as readonly string[]).includes(f)),
    completedAt: state?.completedAt ?? null,
    // Only the finish step asks. Every other step would be paying for three
    // queries to render something it does not draw.
    gaps: step === "done" && !state?.completedAt ? (await wizardCompleteness(actor, mode, now)).gaps : [],
  };
}

/**
 * Turn a recorded "yes, list me" into an actual listing, wherever the member has
 * got far enough for it to be possible.
 *
 * 🛑 The answer and the switch are two different facts, and this is the one
 * place that reconciles them. `updateOwnProfile` refuses `directory_opt_in`
 * while a member has nowhere to be found, which is the ordinary state at the
 * question that asks it, because the step collecting addresses comes after; so
 * the `listing` step records the ANSWER in `wants_listing` and the switch is
 * applied later.
 *
 * 🛑 Called from two moments: `listing-where`, where a member who has just added
 * an address is listed there and then, and `wizardCompleteness`, which every
 * shape reaches. `listing-where` alone is not enough: it is
 * `onlyIfSeesInPerson`, so an online-only member never walks it. A refused
 * opt-in comes back as `{ ok: true, optInBlockedReason }`, so a caller that
 * tests only `result.ok` misses it. Idempotent: a no-op for a member already
 * listed, and for one who said no.
 *
 * Returns the refusal, if there still is one, in the member's words.
 */
export async function applyPendingListingOptIn(actor: Actor, mode: WizardMode, now: Date = new Date()): Promise<{ blocked: string | null }> {
  const memberId = actor?.id;
  if (!memberId) return { blocked: null };
  const state = await getWizardState(memberId, mode, now);
  if (!state?.wantsListing) return { blocked: null };
  const result = await updateOwnProfile(actor, { directoryOptIn: true });
  return { blocked: result.ok ? (result.optInBlockedReason ?? null) : null };
}

/** One thing standing between the member and a finished journey. */
export type WizardGap = {
  /** The step that fixes it — never a field, always a place they can go. */
  step: OnboardingStepKey;
  /** That step's own rail label, so the gap names a thing they can see. */
  label: string;
  href: string;
  /** What is missing, in the member's words. */
  detail: string;
};

/**
 * IS THIS JOURNEY ACTUALLY FINISHED? The one check the last step runs, and the
 * only thing that lets a confirmation be recorded.
 *
 * 🛑 The last step is the Submit. The rail navigates freely, so a member can
 * reach the end having skipped anything, and the requirement has to be asked
 * once, at the end, about the whole journey rather than per screen.
 *
 * 🛑 It names a step and links to it, never a field. Every gap below carries the
 * step that fixes it and that step's own rail label, so the words in the
 * message are the words in the rail.
 *
 * 🛑 No confirmation is recorded while a gap is open. The renewal banner goes
 * on showing an unconfirmed member, and a confirmation written over an
 * incomplete record would switch it off for a year.
 *
 * What it does NOT check is anything optional. Email preferences, equality
 * monitoring, the photograph, the listing prose: skipping those is an answer,
 * and the wizard's own step list already says which steps are `skippable`.
 */
export async function wizardCompleteness(actor: Actor, mode: WizardMode, now: Date = new Date()): Promise<{ complete: boolean; gaps: WizardGap[] }> {
  const memberId = actor?.id;
  if (!memberId) return { complete: false, gaps: [] };

  const gaps: WizardGap[] = [];
  const labelFor = (key: OnboardingStepKey): string => {
    const def = ONBOARDING_STEPS.find((s) => s.key === key);
    return def ? onboardingStepTitle(def, mode) : key;
  };
  const add = (step: OnboardingStepKey, detail: string): void => {
    gaps.push({ step, label: labelFor(step), href: wizardStepHref(mode, step), detail });
  };

  const [profile, shape, studentCheck] = await Promise.all([getOwnProfile(actor), wizardShapeFor(actor, mode, now), getStudentCheck(actor, now)]);

  // 1. What the Society cannot hold a member without — lib/required-details.ts,
  //    the same rule the details step marks and its route refuses on.
  const missingDetails = missingRequiredDetails({
    name: profile?.name,
    email: profile?.email,
    address: profile?.address,
    town: profile?.town,
    postcode: profile?.postcode,
    country: profile?.country,
  });
  if (missingDetails.length > 0) add("details", missingDetailsMessage(missingDetails));

  // 2. The still-training question, where it is due AND STILL UNANSWERED.
  //
  // 🛑 `applicable` alone is the wrong predicate: it is a pure WINDOW test
  // (`daysLeft <= max(offsets)` in `getStudentCheck`) that says nothing about
  // whether the member has replied, so a student who answered would owe a gap
  // that pressing the step cannot close. The question is the one
  // `wizardShapeFor` asks about the same column: was this member's answer given
  // in the CURRENT cycle? Same window idiom as `confirmedThisCycle`.
  //
  // `answeredAt` crosses the service boundary as an ISO STRING, not a Date
  // (`getStudentCheck` serialises it for the account island), so it is parsed
  // here rather than handed straight to a predicate that calls `.getTime()`.
  if (studentCheck.applicable) {
    const cycleEnd = await renewalCycleEnd(memberId, now);
    const answeredAt = studentCheck.answeredAt ? new Date(studentCheck.answeredAt) : null;
    if (!confirmedThisCycle({ completedAt: answeredAt, cycleEnd, now })) {
      add("training", "We need to know whether you are still training.");
    }
  }

  // 3. Nobody is listed with nowhere to be found: `canListInDirectory`, the
  //    shared invariant, asked of the member's ANSWER rather than of
  //    `directory_opt_in`. The opt-in is refused while a member is unplaceable,
  //    which is the ordinary state at the question that asks it, so reading it
  //    here would let a willing member finish unlisted having said yes.
  //
  // 🛑 The switch is applied HERE first, for every shape, and only then is the
  // result judged: `canListInDirectory` alone is true of a member whose opt-in
  // was refused earlier and never re-applied.
  if (shape.mayList !== false && shape.listed) {
    await applyPendingListingOptIn(actor, mode, now);
    const placement = await directoryPlacement(memberId);
    if (!canListInDirectory(placement)) {
      // 🛑 THE STEP THAT FIXES IT IS NOT THE SAME STEP FOR EVERYBODY, and naming
      // one they do not walk is a link to a redirect. "Where you see clients in
      // person" is `onlyIfSeesInPerson`; an online-only member's addresses live
      // on their own record, which is "Check we hold the right details" — the step that
      // `listing-where` itself bounces to when there is no home address
      // (`resolveWizardStep`, `address_needed_first`).
      const walksWhere = onboardingStepsFor(shape).some((s) => s.key === "listing-where");
      if (walksWhere) add("listing-where", "You asked to be in Find a therapist, so we need at least one address to find you at.");
      else add("details", "You asked to be in Find a therapist, so we need a postcode or town to find you at.");
    }
  }

  // 4. Nothing will collect this membership.
  //
  // 🛑 The checks above are about what the Society holds; this one is about
  // whether they are still a member next year. The confirmation is not cosmetic:
  // `hasConfirmedThisCycle` stops their renewal reminders for the cycle and
  // `renewalIsDue` stops showing them the renewal banner, so a member who
  // confirmed with no payment arranged would lapse with nothing to collect.
  //
  // 🛑 Gated on `showsPayment` first, so it can never name a step the member
  // does not walk. A life member has no payment step and owes nothing.
  //
  // This is the backstop: the payment step leads every round that has one
  // (`orderedSteps` in lib/onboarding-steps.ts), but the rail navigates freely
  // and the step is `skippable`, so a member can still reach the end owing a
  // card, and the Submit refuses.
  //
  // 🛑 And only where the ask can be answered (`ownCardCaptureAvailable`): while
  // Stripe is dormant no button can save a card, and a gap that pressing the
  // step cannot close would hold the member with no exit. The same before
  // launch, when the card step asks for nothing (`cardsOpenAtLaunch`).
  if (shape.showsPayment && !cardsOpenAtLaunch()) {
    const prompt = await ownCardPrompt(memberId, now);
    if (prompt.needed && (await ownCardCaptureAvailable(memberId))) {
      // Their year has already run out, so what is owed is money today rather
      // than a card for later — the same split `isOverdueRenewal` makes on the
      // step itself, so the gap and the button it links to say one thing.
      // 🛑 The renewal date is when the fee is due, never when the membership
      // ends: an unpaid member stays active through the grace period
      // (`runLapseMemberships`), so no end date is named.
      add(
        "card",
        prompt.overdue
          ? "Your membership year has run out, so this year’s fee is still to pay."
          : `Nothing is set up to collect your renewal${prompt.renewsOn ? ` on ${prompt.renewsOn}` : ""}. If you do nothing, your membership will end.`,
      );
    }
  }

  return { complete: gaps.length === 0, gaps };
}

/**
 * Where `/renew` sends a member who has just arrived.
 *
 * Resume where they stopped, or start at the top. A member who has already
 * confirmed this cycle is not walked round again — the entry page says so
 * instead, because silently redirecting somebody who followed a reminder link
 * to a page that looks like the one they filled in last week is how a member
 * decides the site has lost their answers.
 */
export async function renewEntry(actor: Actor, now: Date = new Date()): Promise<{ confirmed: boolean; href: string; cycleEnd: Date | null }> {
  const memberId = actor?.id;
  const shape = await wizardShapeFor(actor, "renew", now);
  const first = firstOnboardingStep(shape);
  if (!memberId) return { confirmed: false, href: wizardStepHref("renew", first), cycleEnd: null };
  const state = await getWizardState(memberId, "renew", now);
  if (state?.completedAt && confirmedThisCycle({ completedAt: state.completedAt, cycleEnd: state.cycleEnd, now })) {
    return { confirmed: true, href: wizardStepHref("renew", "done"), cycleEnd: state.cycleEnd };
  }
  // Resume only onto a step they actually walk — a resume point saved before an
  // answer changed their shape (a tier move, a listing declined) must not send
  // them to a step that no longer exists for them.
  const resume = state?.step && onboardingStepsFor(shape).some((s) => s.key === state.step) ? state.step : first;
  return { confirmed: false, href: wizardStepHref("renew", resume), cycleEnd: state?.cycleEnd ?? null };
}

/**
 * How far the annual round has got, for the office.
 *
 * The cut-over's equivalent is `welcomeProgress` in services/onboarding.ts, and
 * they are deliberately separate numbers: "moved across once" and "confirmed
 * this year" are different questions with different denominators.
 */
export async function renewalCheckProgress(now: Date = new Date()): Promise<{ started: number; completed: number }> {
  const cutoff = new Date(now.getTime() - 365 * 86_400_000);
  const [row] = await db
    .select({
      started: sql<number>`count(*)`,
      completed: sql<number>`count(*) filter (where ${memberRenewalChecks.completedAt} is not null)`,
    })
    .from(memberRenewalChecks)
    .where(sql`${memberRenewalChecks.startedAt} >= ${cutoff}`);
  return { started: Number(row?.started ?? 0), completed: Number(row?.completed ?? 0) };
}
