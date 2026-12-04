/**
 * The member wizard: ONE journey with TWO MODES.
 *
 * - `welcome`: the cut-over. Every member inherited from WordPress walks it
 *   once, entered by the set-password link in the one welcome email.
 * - `renew`: the annual round. Every member walks it every year, entered from
 *   `/renew` behind an ordinary sign-in, dated off something the individual
 *   member owns (their renewal date; for a life member, their anniversary).
 *
 * 🛑 Two modes, not two wizards: a second wizard beside the first is two sets
 * of steps to keep in step.
 *
 * Client-safe and canonical: the pages, the progress rail and the services all
 * read this list, so a step cannot exist in one and not the others.
 *
 * 🛑 Every step costs completion, and each one here exists because the data
 * behind it has no other source. Email preferences earns a step rather than a
 * checkbox because the Society holds FOUR separate consents and a master
 * switch, and collapsing them into one yes/no would record a decision the
 * member did not make about three of them.
 */

/**
 * 🛑 THE MODE IS A PROPERTY OF THE JOURNEY, NOT OF THE MEMBER. The same member
 * walks `welcome` once and `renew` every year afterwards, and the two ask
 * overlapping questions for different reasons — which is why the copy differs
 * per mode (`renewTitle` below) while the steps do not fork.
 */
export type WizardMode = "welcome" | "renew";

export function isWizardMode(value: string | undefined): value is WizardMode {
  return value === "welcome" || value === "renew";
}

/**
 * The mode a form POST belongs to, from its own hidden field.
 *
 * 🛑 It defaults to `welcome`, so a request without a `mode` field (a stale
 * tab, a hand-made POST, a spec written against older markup) lands in the
 * cut-over. The annual round is the case that has to say so.
 */
export function wizardModeFrom(value: FormDataEntryValue | string | null | undefined): WizardMode {
  const s = typeof value === "string" ? value : undefined;
  return isWizardMode(s) ? s : "welcome";
}

/** Where each mode's steps live. The rail, the skip links and every redirect
 *  build their URLs from this, so a mode cannot half-exist in the routing. */
export function wizardBasePath(mode: WizardMode): string {
  return mode === "renew" ? "/renew/step" : "/welcome/step";
}

export function wizardStepHref(mode: WizardMode, key: OnboardingStepKey): string {
  return `${wizardBasePath(mode)}/${key}`;
}

/**
 * Two-factor set-up, straight after the welcome link's password and before the
 * numbered steps. Not a numbered step: it has no place on the
 * rail and nothing to resume. While staff two-factor is required, the steps
 * send an unenrolled staff member back to it; everyone else may skip it.
 */
export const WELCOME_TWO_FACTOR_PATH = "/welcome/two-factor";

/**
 * The Find a therapist yes/no, and the marker saying it was PUT.
 *
 * 🛑 The answer is a radio field, not the submit button, and the route reads
 * the answer only alongside `LISTING_SUBMITTED_FIELD`. A POST carrying no
 * answer (a hand-made request, an Enter press, a browser that declines to
 * send a button) must read as unanswered, never as "No, exclude me", which
 * would drop every Find a therapist step from the member's journey.
 *
 * Both names live here rather than being typed on each side: a name spelled one
 * way in the markup and another in the route is a field that posts and is never
 * read.
 */
export const LISTING_OPT_IN_FIELD = "optIn";
export const LISTING_SUBMITTED_FIELD = "optInSubmitted";

export const ONBOARDING_STEPS = [
  {
    key: "welcome",
    group: 1,
    /** Used in the URL: /welcome/step/<key>. */
    title: "Welcome",
    /**
     * The rail's label.
     *
     * 🛑 THE RAIL LABEL AND THE PAGE HEADING SAY THE SAME THING, and most of
     * them carry a VERB. A rail reading "Your details" beside a page headed
     * "Check we hold the right details" makes a reader wonder whether they are two things.
     */
    railLabel: "Welcome",
    /** A step the member can pass over without answering anything. */
    skippable: false,
    /**
     * 🛑 THE ONE STEP THAT IS CUT-OVER ONLY. It introduces a platform the member
     * has never seen; a member arriving at their fourth annual renewal has seen
     * it three times, and being welcomed to it again reads as a mailing sent to
     * the wrong list.
     */
    modes: ["welcome"],
    /**
     * 🛑 IT ASKS FOR NOTHING, WHICH IS WHY THE PAYMENT STEP GOES ROUND IT. The
     * payment step leads every round that has one (see `orderedSteps`), and
     * "first" there means first of the steps that COLLECT something: a member
     * who has just followed the set-password link into a platform they have
     * never seen meets an introduction before a request for a card.
     *
     * A field rather than a `key === "welcome"` test in the ordering, because
     * what earns the exemption is the property, not the name: a second
     * introduction step would need the same treatment and would not be spelled
     * the same way.
     */
    intro: true,
  },
  {
    key: "details",
    group: 2,
    // The benefit is the Society holding the right details.
    title: "Check we hold the right details",
    railLabel: "Check we hold the right details",
    skippable: true,
    modes: ["welcome", "renew"],
  },
  // 🛑 It must come before the payment step, because its answer decides the
  // price: a student who says they have finished renews onto the tier they
  // chose, at that tier's rate, in this same journey, so asking after the
  // payment step would charge last year's rate. `decidesPrice` below is that
  // rule made machine-readable.
  //
  // 🛑 Its own group, and its number is safe to give: a step that vanished when
  // answered would shift every step behind it under the member. This one does
  // not vanish: `wizardShapeFor` sets `studentCheckDue` from
  // `applicable || answeredThisCycle`, so answering "I have finished" (which
  // moves the member onto a tier that stops asking) leaves the step in their
  // rail for the rest of the cycle.
  //
  // "Where due" in BOTH modes: `getStudentCheck` in services/membership.ts,
  // which reads `membership_tiers.asks_still_training`. Not a slug: a second
  // training-shaped tier is a tier, not a special case.
  {
    key: "training",
    group: 3,
    title: "Are you still in training?",
    // A question, like "Include in Find a therapist?" below. The rule is that
    // the rail and the heading say the same thing, not that every label is a
    // verb phrase — and a question the member answers is clearer named as one.
    railLabel: "Are you still in training?",
    skippable: true,
    onlyIfStudentCheckDue: true,
    modes: ["welcome", "renew"],
    /**
     * 🛑 THIS ANSWER SETS THE PRICE, SO NOTHING THAT CHARGES MONEY MAY PRECEDE
     * IT. A student ending a free year is both things at once: nothing will
     * collect them, and their rate changes if they say they have finished. So
     * the payment step leads everything it can, and it cannot lead the question
     * that decides what it asks for. See `orderedSteps`.
     */
    decidesPrice: true,
  },
  // 🛑 Its own numbered step, and the first for every member who has one, after
  // only the introduction and the price question (see `orderedSteps`).
  // Confirming what is about to leave their account is the reason the member
  // opened the round, and the one screen that decides whether the rest is worth
  // filling in. `onboardingStepLabel` numbers by the group's POSITION in this
  // member's own list, so a member with no payment step simply has one fewer
  // number and the rail closes up: counts differ between members, but none of
  // them ever gets a GAP.
  //
  // 🛑 In the cut-over, arranging a card takes this step out of the member's
  // shape, so their rail loses a number and the steps behind it move up one. The
  // return from Stripe is rendered on this step by `resolveWizardStep` before the
  // shape is re-read, so nothing moves under the member while they are looking
  // at the confirmation.
  //
  // A migrated member arrives with no card, so this is the one moment the whole
  // membership passes through a screen that can ask for one.
  //
  // `onlyIfPaymentStep`, not "only if a card is needed": in the annual round the
  // step is shown to a member who ALREADY HAS a card, to show what is about to be
  // taken and from which card. What is constant across both modes is "this
  // member has a payment step"; the modes differ in what makes that true, and
  // the service that knows the mode computes it (`wizardShapeFor`).
  {
    key: "card",
    group: 4,
    title: "Keep your membership running",
    railLabel: "Keep your membership running",
    // In the annual round nothing is being kept running — it is running, and
    // this is the year's payment. A life member never reaches it at all.
    renewTitle: "Your renewal",
    renewRailLabel: "Your renewal",
    skippable: true,
    onlyIfPaymentStep: true,
    modes: ["welcome", "renew"],
  },
  {
    key: "email",
    group: 5,
    // One heading in both modes. "Confirm" is true of both: the boxes arrive
    // holding whatever is on file, including nothing, and pressing on is the
    // member confirming it.
    title: "Confirm your email preferences",
    railLabel: "Confirm your email preferences",
    skippable: true,
    modes: ["welcome", "renew"],
  },
  // 🛑 THE WHOLE OF FIND A THERAPIST IS ABSENT FOR A MEMBER WHOSE TIER CARRIES
  // NO LISTING (a student cannot list themselves until qualified). Not asked and
  // answered no: not asked. Putting the question to somebody who cannot act on
  // the answer is the case `onlyIfPaymentStep` already covers for the card: a
  // step that can only end one way wastes the one journey a member makes.
  {
    key: "listing",
    group: 6,
    title: "Include in Find a therapist?",
    railLabel: "Include in Find a therapist?",
    skippable: true,
    onlyIfListingAllowed: true,
    modes: ["welcome", "renew"],
  },
  // 🛑 `listing-about` and `listing-where` are reached only by a yes, and they
  // are separate PAGES rather than a longer listing step. The listing asks for a
  // lot (the whole §78 set plus every address somebody practises at), and
  // putting it under the yes/no on one page makes the decision look like the
  // start of a form rather than a decision.
  //
  // They share the listing step's number for the same reason: a member who says
  // no never sees them, and a rail promising five steps to somebody who will
  // take three is a rail that lies.
  {
    key: "listing-about",
    group: 6,
    // Names the product, like every other heading in this group, and says what to
    // do with it ("Check we hold the right details", "Confirm your email preferences").
    title: "Check your Find a therapist listing",
    railLabel: "Check your Find a therapist listing",
    skippable: true,
    onlyIfListed: true,
    onlyIfListingAllowed: true,
    modes: ["welcome", "renew"],
  },
  {
    key: "listing-where",
    group: 6,
    // 🛑 THE HEADING SAYS WHY THE STEP EXISTS: it appears only because the member
    // answered "in person" on the step before, and naming the condition in the
    // heading stops the step needing a sentence under it explaining why it
    // appeared.
    //
    // "Clients", not "people", throughout this step and the one before it: the
    // reader is a therapist, and the person they see is a client.
    title: "Where you see clients in person",
    railLabel: "Where you see clients in person",
    skippable: true,
    onlyIfListed: true,
    onlyIfListingAllowed: true,
    // 🛑 ONLY IF THEY SEE CLIENTS IN PERSON. A member who works online has no
    // room for anybody to come to, so every question on this step is about
    // something that does not exist for them.
    //
    // 🛑 IT LEAVES THE RAIL ENTIRELY RATHER THAN GREYING OUT. The rail must not
    // promise a step the member will not take; that is the same rule as the whole
    // of Find a therapist for a tier with no listing, and as the payment step for a
    // member with nothing to pay. The answer that decides it is on
    // `listing-about`, the step immediately before, so it appears in the rail the
    // moment it becomes true and goes the moment it does not.
    onlyIfSeesInPerson: true,
    modes: ["welcome", "renew"],
  },
  // 🛑 EQUALITY MONITORING IS NOT A STEP. Every step is revisitable until Submit,
  // but `equality_responses` carries NO member id (§79), so answers are
  // unfindable the moment they are given and cannot be edited. So the survey is
  // asked on the far side of the Submit, where "send" is the honest verb.
  //
  // 🛑 It stands between the Submit and the confirmation, not on it. This step's
  // URL renders three pages in sequence: Submit, then the survey under its own
  // heading, then the confirmation, and `doneTitle` / `doneRailLabel` below
  // belong to the third alone. `askEquality` in services/member-wizard.ts picks;
  // `StepDone.astro` documents the three.
  //
  // `shouldAskEquality` gates it per cycle, `recordEqualityPrompt` records a
  // skip, and it is re-asked every year on purpose, since things change. Last
  // year's answers are NOT pre-filled and cannot be: see
  // `services/equality-monitoring.ts` rule 07.
  //
  // 🛑 The survey has a rail entry after this step but no step definition (see
  // `surveyRailNumber` and `surveyDue` on `WizardShape`), because a step
  // definition is an address, and the survey lives at THIS step's address as the
  // second of three pages. The "Step n of m" line is suppressed there: the count
  // reports position among the numbered steps, and the survey is past the last
  // of them.
  //
  // 🛑 The last step is named for what the button does: "Submit". The checking
  // is the SERVER's (`wizardCompleteness`), and what the member sees is either a
  // short list of what is missing or nothing at all.
  //
  // The heading and the rail label BOTH change when the round is recorded, in
  // both modes, so the press is visible from the rail as well as from the page.
  // Two done-titles because the two modes finish different things: a renewal is
  // a year confirmed, and the cut-over is a member set up on a platform they had
  // never seen. Neither says "you're ready to go" before it is true.
  {
    key: "done",
    group: 7,
    title: "Submit",
    railLabel: "Submit",
    /** After the confirmation is recorded — the cut-over's ending. */
    doneTitle: "Setup complete",
    doneRailLabel: "Setup complete",
    /** …and the annual round's. Nothing is starting: they were already a member
     *  this morning, and what changed is that this year's details are confirmed. */
    renewDoneTitle: "Renewal complete",
    renewDoneRailLabel: "Renewal complete",
    skippable: false,
    modes: ["welcome", "renew"],
  },
] as const;

export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];
export type OnboardingStepKey = OnboardingStep["key"];

export const ONBOARDING_STEP_KEYS: readonly OnboardingStepKey[] = ONBOARDING_STEPS.map((s) => s.key);

/**
 * WHO walks WHICH steps: every fact the step list filters on, in one object.
 *
 * 🛑 An object rather than positional arguments: five positional booleans is a
 * call nobody can read and everybody can transpose, and getting two the wrong
 * way round drops a step from a rail silently.
 *
 * 🛑 THE DEFAULTS POINT IN DIFFERENT DIRECTIONS, AND EACH ONE IS THE SAFE
 * DIRECTION FOR ITS OWN QUESTION. The rule is that the default has to be what an
 * ordinary member gets:
 *
 * - `showsPayment` DEFAULTS FALSE. A call site that has not been told about the
 *   payment step leaves it out, rather than promising a rail entry nothing will
 *   render.
 * - `studentCheckDue` DEFAULTS FALSE, for the same reason: almost nobody is due
 *   it, and inventing the step for a caller that did not ask is worse than
 *   omitting it.
 * - `mayList` DEFAULTS TRUE. Almost nobody is on a tier that carries no listing,
 *   so a call site that has not been told does not silently drop a step from
 *   everybody's rail. It is false only where the answer has actually been
 *   looked up: `mayListInDirectory` in services/directory-eligibility.ts.
 * - `listed` DEFAULTS TRUE.
 * - `mode` DEFAULTS to `welcome`, so a caller that names no mode means the
 *   cut-over.
 */
export interface WizardShape {
  mode?: WizardMode;
  /** Whether this member is joining the directory: `listing-about` and `listing-where` exist only then. */
  listed?: boolean;
  /** Whether this member walks the payment step. In `welcome` that is "has no
   *  card behind their membership"; in `renew` it is "has something to pay or
   *  confirm", which a life member never does. See `card` above. */
  showsPayment?: boolean;
  /**
   * Whether the MEMBERSHIP SURVEY is still to be settled this cycle: the one page
   * in the journey that has no step of its own.
   *
   * It gets a rail entry so the rail's rule (the label and the heading say the
   * same thing) holds on the survey page too: `06 Membership survey` after
   * `05 Submit`, numbered like the rest, current while the member is standing on
   * it, and ABSENT for a member who answered or skipped earlier in the cycle,
   * because the rail must not list a page the member will not walk.
   *
   * 🛑 A RAIL ENTRY, NOT A STEP. The survey has no URL of its own: it is the
   * second of three pages the finish step's address renders (`StepDone.astro`),
   * which is what lets one press of Submit record the round and hand back the
   * questions. Putting it in `ONBOARDING_STEPS` would give it an address a
   * member could open before submitting. So the list holds the steps, this flag
   * holds the page, and `surveyRailNumber` gives it the number that follows them.
   *
   * DEFAULTS FALSE: a call site that has not looked it up draws no survey entry,
   * rather than promising a page that may not be asked.
   */
  surveyDue?: boolean;
  /** Whether this member's TIER carries a Find a therapist listing at all. */
  mayList?: boolean;
  /** Whether this member is due the "are you still in training?" question, as
   *  `wizardShapeFor` computes it. */
  studentCheckDue?: boolean;
  /**
   * Whether this member sees anybody face to face: the answer given on
   * `listing-about`, which decides whether `listing-where` exists at all.
   *
   * 🛑 DEFAULTS TRUE, the same direction as `mayList` and for the same reason.
   * A member who has never been asked reads as "both" (`practiceModeFrom` on an
   * empty array), which is most of the register, so a call site that has not
   * looked it up does not silently drop a step from everybody's rail. It is
   * false only where the answer has actually been read: `wizardShapeFor`.
   */
  seesInPerson?: boolean;
}

type ResolvedShape = Required<WizardShape>;

function resolve(shape: WizardShape = {}): ResolvedShape {
  return {
    mode: shape.mode ?? "welcome",
    listed: shape.listed ?? true,
    showsPayment: shape.showsPayment ?? false,
    surveyDue: shape.surveyDue ?? false,
    mayList: shape.mayList ?? true,
    studentCheckDue: shape.studentCheckDue ?? false,
    seesInPerson: shape.seesInPerson ?? true,
  };
}

/** The steps only a member who joins the directory ever sees. */
const LISTING_ONLY: readonly OnboardingStepKey[] = ONBOARDING_STEPS.filter((s) => "onlyIfListed" in s && s.onlyIfListed).map((s) => s.key);

export const isListingStep = (key: OnboardingStepKey): boolean => LISTING_ONLY.includes(key);

/** The steps only a member with something to pay or confirm ever sees. */
const PAYMENT_ONLY: readonly OnboardingStepKey[] = ONBOARDING_STEPS.filter((s) => "onlyIfPaymentStep" in s && s.onlyIfPaymentStep).map((s) => s.key);

export const isPaymentStep = (key: OnboardingStepKey): boolean => PAYMENT_ONLY.includes(key);

/** The steps only a member due the still-training question ever sees. */
const STUDENT_CHECK_ONLY: readonly OnboardingStepKey[] = ONBOARDING_STEPS.filter(
  (s) => "onlyIfStudentCheckDue" in s && s.onlyIfStudentCheckDue,
).map((s) => s.key);

export const isStudentCheckStep = (key: OnboardingStepKey): boolean => STUDENT_CHECK_ONLY.includes(key);

/** Every step about Find a therapist — the question and the two pages behind a
 *  yes. A member on a tier that carries no listing sees none of them. */
const LISTING_ALLOWED_ONLY: readonly OnboardingStepKey[] = ONBOARDING_STEPS.filter((s) => "onlyIfListingAllowed" in s && s.onlyIfListingAllowed).map(
  (s) => s.key,
);

export const isDirectoryStep = (key: OnboardingStepKey): boolean => LISTING_ALLOWED_ONLY.includes(key);

/** The steps only a member who sees people face to face ever walks. */
const IN_PERSON_ONLY: readonly OnboardingStepKey[] = ONBOARDING_STEPS.filter((s) => "onlyIfSeesInPerson" in s && s.onlyIfSeesInPerson).map((s) => s.key);

export const isInPersonStep = (key: OnboardingStepKey): boolean => IN_PERSON_ONLY.includes(key);

/** The steps that introduce the journey and collect nothing — see `intro`. */
const INTRO_ONLY: readonly OnboardingStepKey[] = ONBOARDING_STEPS.filter((s) => "intro" in s && s.intro).map((s) => s.key);

export const isIntroStep = (key: OnboardingStepKey): boolean => INTRO_ONLY.includes(key);

/** The steps whose answer decides what the payment step asks for — see
 *  `decidesPrice` on the training step. */
const DECIDES_PRICE: readonly OnboardingStepKey[] = ONBOARDING_STEPS.filter((s) => "decidesPrice" in s && s.decidesPrice).map((s) => s.key);

export const decidesPrice = (key: OnboardingStepKey): boolean => DECIDES_PRICE.includes(key);

/**
 * THE ORDER THIS MEMBER'S STEPS COME IN: canonical, except that the payment
 * step leads whenever this member has one.
 *
 * 🛑 THE ORDER IS PART OF THE SHAPE, NOT A PROPERTY OF THE LIST, and it lives in
 * this file for the reason the file exists: the pages, the rail, the redirects
 * and the services all read one list, so a step cannot sit in one place on
 * screen and another in the routing. Special-casing the entry page would put
 * the payment step first for the member who arrives from `/renew` and in the
 * middle for one who arrives from a reminder link, a bookmark or the rail.
 *
 * 🛑 AFTER THE INTRODUCTION, NOT BEFORE IT. See `intro` on the welcome step: in
 * the cut-over the first screen a migrated member ever sees is the one telling
 * them what this platform is, and it asks for nothing. The annual round has no
 * introduction, so there "after the introduction" is simply first.
 *
 * 🛑 AND AFTER THE QUESTION THAT SETS THE PRICE, WHICH IS THE ONE THING PAYMENT
 * MAY NOT OVERTAKE. "Are you still in training?" decides which tier the member
 * renews on and therefore what the payment step asks for, so a student ending
 * a free year, who is both card-less and about to change rate, would otherwise
 * be charged last year's student rate. They answer ONE question before meeting
 * the money, not a whole round of them.
 *
 * One order for everybody: the money is what the member came to see, whether
 * or not anything needs arranging, so `showsPayment` is the whole condition.
 * `ownCardPrompt().needed` separately draws the payment GAP that refuses the
 * Submit (`wizardCompleteness`), so a member with nothing behind their
 * membership is stopped at the end as well as asked at the start.
 *
 * The number moves with the order: each step is its own group, so a renewing
 * member with something to pay reads 01 Your renewal, 02 Check we hold the right details.
 * The rule that survives is `onboardingStepLabel`'s: no GAPS, ever. The number
 * is the group's position in this member's own list, so however the steps are
 * ordered or filtered the rail counts from one without a hole.
 */
function orderedSteps(s: ResolvedShape): readonly OnboardingStep[] {
  if (!s.showsPayment) return ONBOARDING_STEPS;
  // 🛑 THE PRICE QUESTION TRAVELS WITH THE PAYMENT STEP RATHER THAN HOLDING IT
  // BACK: a student ending a free year is due both, and leaving the question in
  // place would put the details step in front of the money again. So the two
  // move together, in the order they already have: the question that sets the
  // rate, then the rate. A member who is not due the question never sees it and
  // starts at the payment step, because the filter removes it from their journey.
  const lead = ONBOARDING_STEPS.filter((step) => decidesPrice(step.key) || isPaymentStep(step.key));
  const rest = ONBOARDING_STEPS.filter((step) => !decidesPrice(step.key) && !isPaymentStep(step.key));
  const at = rest.findIndex((step) => !isIntroStep(step.key));
  const cut = at < 0 ? rest.length : at;
  return [...rest.slice(0, cut), ...lead, ...rest.slice(cut)];
}

/**
 * Retired step keys, and where a member holding one of their URLs should land.
 *
 * `equality` is part of the finish page, so its links go to the finish. A
 * retired step is a redirect, not a 404 and never a reset: an unknown step
 * falls back to STEP ONE, which would restart a journey the member was most of
 * the way through.
 */
export const RETIRED_ONBOARDING_STEPS: Record<string, OnboardingStepKey> = {
  equality: "done",
};

export function isOnboardingStep(value: string | undefined): value is OnboardingStepKey {
  return value !== undefined && ONBOARDING_STEP_KEYS.includes(value as OnboardingStepKey);
}

/** Whether a step belongs to a mode at all — the matrix, asked one cell at a time. */
export function stepInMode(key: OnboardingStepKey, mode: WizardMode): boolean {
  const step = ONBOARDING_STEPS.find((s) => s.key === key);
  return step ? (step.modes as readonly WizardMode[]).includes(mode) : false;
}

/**
 * The steps THIS member walks.
 *
 * 🛑 A member who is not joining the directory never sees `listing-about` or
 * `listing-where`, so the rail must not count them. A rail promising six steps
 * to somebody who will take four is a rail that lies, and the count is the only
 * thing telling them how much is left. The payment step is the same rule for a
 * different question, and so is the student check.
 */
export function onboardingStepsFor(shape: WizardShape = {}): readonly OnboardingStep[] {
  const s = resolve(shape);
  return orderedSteps(s).filter(
    (step) =>
      (step.modes as readonly WizardMode[]).includes(s.mode) &&
      (s.mayList || !isDirectoryStep(step.key)) &&
      (s.listed || !isListingStep(step.key)) &&
      (s.showsPayment || !isPaymentStep(step.key)) &&
      (s.studentCheckDue || !isStudentCheckStep(step.key)) &&
      (s.seesInPerson || !isInPersonStep(step.key)),
  );
}

/**
 * The step's heading and rail label in this mode: see `renewTitle` above.
 *
 * 🛑 `done` IS A THIRD ARGUMENT, NOT A FOURTH PAIR OF FIELDS ON EVERY STEP. Only
 * the last step has anything to say about being finished; every other step reads
 * the same before and after, so the flag simply never matches. Passing it here
 * rather than branching at each call site keeps the heading on the page and the
 * label in the rail from disagreeing about whether the journey is recorded.
 */
export function onboardingStepTitle(step: OnboardingStep, mode: WizardMode = "welcome", done = false): string {
  if (done && mode === "renew" && "renewDoneTitle" in step) return step.renewDoneTitle;
  if (done && "doneTitle" in step) return step.doneTitle;
  return mode === "renew" && "renewTitle" in step ? step.renewTitle : step.title;
}

export function onboardingStepRailLabel(step: OnboardingStep, mode: WizardMode = "welcome", done = false): string {
  if (done && mode === "renew" && "renewDoneRailLabel" in step) return step.renewDoneRailLabel;
  if (done && "doneRailLabel" in step) return step.doneRailLabel;
  return mode === "renew" && "renewRailLabel" in step ? step.renewRailLabel : step.railLabel;
}

/**
 * What the rail prints beside a step: "01", or "4a" where a group has parts.
 *
 * 🛑 THE NUMBER MUST NOT MOVE WITH AN ANSWER THE MEMBER CAN CHANGE. So the
 * GROUP is the number, and Find a therapist's extra pages are lettered within
 * the listing step's group rather than numbered as steps of their own: saying
 * yes and then no moves nothing.
 *
 * 🛑 IT IS AN ANSWER THAT MUST NOT MOVE IT, NOT A MEMBER. Two members walking
 * different journeys have different numbers: an online-only member loses
 * `listing-where` and a tier with no listing loses the whole of Find a
 * therapist. What none of them ever gets is a HOLE, because the number is the
 * group's POSITION in this member's own list.
 *
 * The letter appears only where a group actually has more than one visible step,
 * so a member who says no sees a plain "04" rather than a lonely "4a".
 *
 * 🛑 THE NUMBER IS THE GROUP'S POSITION, NOT ITS `group` FIELD. They differ for
 * a member whose tier carries no listing, and for every member in the annual
 * round, which has no group 1 at all. Reading `group` there would print 02, 03,
 * 04, 05, 06 and call it a five-step wizard. Position makes it one to five, and
 * every mode counts from one.
 */
export function onboardingStepLabel(key: OnboardingStepKey, shape: WizardShape = {}): string {
  const steps = onboardingStepsFor(shape);
  const step = steps.find((s) => s.key === key);
  if (!step) return "";
  const number = [...new Set(steps.map((s) => s.group))].indexOf(step.group) + 1;
  const siblings = steps.filter((s) => s.group === step.group);
  if (siblings.length < 2) return String(number).padStart(2, "0");
  return `${number}${String.fromCharCode(97 + siblings.indexOf(step))}`;
}

/** How many NUMBERED steps this member walks — groups, not pages. */
export function onboardingStepCount(shape: WizardShape = {}): number {
  return new Set(onboardingStepsFor(shape).map((s) => s.group)).size;
}

export function onboardingStepIndex(key: OnboardingStepKey, shape: WizardShape = {}): number {
  return onboardingStepsFor(shape).findIndex((s) => s.key === key);
}

/**
 * The step after this one, or null at the end.
 *
 * 🛑 NULL FOR A STEP THIS MEMBER DOES NOT WALK, never the first step:
 * `onboardingStepIndex` answers -1 for an absent key, and `steps[-1 + 1]` is a
 * perfectly good step that would send the member back to the start with no sign
 * anything was wrong. See `nextWalkableStep` for the question most callers mean.
 */
export function nextOnboardingStep(key: OnboardingStepKey, shape: WizardShape = {}): OnboardingStepKey | null {
  const steps = onboardingStepsFor(shape);
  const i = onboardingStepIndex(key, shape);
  if (i < 0) return null;
  return steps[i + 1]?.key ?? null;
}

/**
 * Where to send somebody who has landed on a step that is not theirs: the next
 * step they do walk, in this member's order of the FULL list.
 *
 * 🛑 THE FULL LIST, NOT THEIR FILTERED ONE, because the step they asked for is by
 * definition missing from their list: there is no "after" to read. Walking the
 * full list from where the absent step sits and taking the first one they do
 * reach is what turns "a student asked for the listing question" into the finish
 * step, stepping over the two listing pages behind it as well.
 *
 * 🛑 AND THIS MEMBER'S ORDER OF THAT LIST (`orderedSteps`), NOT THE CANONICAL
 * ONE. In canonical order the step after `card` is `email`, but for a member
 * whose payment step leads, `card` is the FIRST step with the whole journey
 * still in front of them, and canonical order would skip their details, the
 * training question and everything else between.
 */
export function nextWalkableStep(key: OnboardingStepKey, shape: WizardShape = {}): OnboardingStepKey {
  const mine = onboardingStepsFor(shape);
  const order = orderedSteps(resolve(shape));
  const from = order.findIndex((s) => s.key === key);
  for (const s of order.slice(from + 1)) {
    if (mine.some((m) => m.key === s.key)) return s.key;
  }
  return mine.at(-1)?.key ?? "done";
}

export function previousOnboardingStep(key: OnboardingStepKey, shape: WizardShape = {}): OnboardingStepKey | null {
  const steps = onboardingStepsFor(shape);
  const i = onboardingStepIndex(key, shape);
  return i > 0 ? (steps[i - 1]?.key ?? null) : null;
}

/** The first step of a mode: where an entry point sends somebody with no
 *  resume point. `welcome` for the cut-over; otherwise the step that leads
 *  (`orderedSteps`), which is the payment step, or the price question before
 *  it, for anybody who has one. It reads the shape's own ordered list rather
 *  than naming a step, which is what makes the funnel, `/renew` and the
 *  required-actions resume land on the same screen as the rail's first entry. */
export function firstOnboardingStep(shape: WizardShape = {}): OnboardingStepKey {
  return onboardingStepsFor(shape)[0]?.key ?? "done";
}

/**
 * The MEMBERSHIP SURVEY's number in the rail: the entry after Submit.
 *
 * 🛑 IT IS NOT A STEP, SO IT CANNOT BE COUNTED WITH THEM. See `surveyDue` on
 * `WizardShape`. It follows the last numbered step, so its number is one past
 * the count and moves with it, exactly as the steps' own numbers do.
 *
 * The LABEL is `EQUALITY_PAGE_TITLE` in lib/equality-monitoring.ts, which is
 * also the page's `<h1>` and its browser title: one string, so the rail and the
 * heading cannot come to say different things.
 */
export function surveyRailNumber(shape: WizardShape = {}): string {
  return String(onboardingStepCount(shape) + 1).padStart(2, "0");
}
