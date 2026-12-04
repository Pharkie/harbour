import { describe, expect, it } from "vitest";

// The wizard's rail: which steps a member walks, in what order, and the number
// each one carries (lib/onboarding-steps.ts).

/**
 * 🛑 THE STEP NUMBER MUST NOT MOVE WITH THE MEMBER'S ANSWER.
 *
 * Numbering the visible steps 1..n would make the finish step "04" for a
 * member who declined a listing and "06" for one who accepted — the same
 * screen with two different numbers, and a member who went back and changed
 * their mind would watch the whole rail shift under them.
 */
describe("the rail numbers groups, not pages", () => {
  it("gives the finish step the same number either way", async () => {
    const { onboardingStepLabel } = await import("../../src/lib/onboarding-steps.js");
    for (const key of ["welcome", "details", "email", "done"] as const) {
      expect(onboardingStepLabel(key, { listed: true }), `${key} moved`).toBe(onboardingStepLabel(key, { listed: false }));
    }
  });

  it("letters Find a therapist's pages rather than numbering them", async () => {
    const { onboardingStepLabel } = await import("../../src/lib/onboarding-steps.js");
    expect(onboardingStepLabel("listing", { listed: true })).toBe("4a");
    expect(onboardingStepLabel("listing-about", { listed: true })).toBe("4b");
    expect(onboardingStepLabel("listing-where", { listed: true })).toBe("4c");
    expect(onboardingStepLabel("done", { listed: true })).toBe("05");
  });

  it("drops the letter when there is only one page in the group", async () => {
    const { onboardingStepLabel } = await import("../../src/lib/onboarding-steps.js");
    // A member who says no sees a plain "04", not a lonely "4a".
    expect(onboardingStepLabel("listing", { listed: false })).toBe("04");
  });

  /**
   * 🛑 FIVE, NOT SIX. Equality monitoring is offered on the completion page
   * rather than as a step, because it is the one screen a member cannot go back
   * and edit, and the rail counts only the steps, with no hole where it would be.
   */
  it("is five numbered steps for everybody", async () => {
    const { onboardingStepCount } = await import("../../src/lib/onboarding-steps.js");
    expect(onboardingStepCount({ listed: true })).toBe(5);
    expect(onboardingStepCount({ listed: false })).toBe(5);
  });

  /**
   * 🛑 AND FOUR, WITH NO HOLE IN THEM, FOR A MEMBER WHOSE TIER CARRIES NO
   * LISTING (a student may not list themselves until qualified). This is the one
   * case where the rail is not five, and the trap it guards is the one the card
   * step's own comment describes: read `step.group` as the number and dropping
   * group 4 prints 01, 02, 03, 05 — a rail with a gap in it, and "Step 05 of 4"
   * underneath on a phone.
   *
   * The assertions above stay true, which is the other half of the claim:
   * numbering by position changes NOTHING for a member who walks all five.
   */
  it("is four, numbered one to four, when the member's tier carries no listing", async () => {
    const { onboardingStepCount, onboardingStepLabel, onboardingStepsFor, nextOnboardingStep } = await import("../../src/lib/onboarding-steps.js");
    const MAY_NOT_LIST = { listed: true, showsPayment: false, mayList: false } as const;

    expect(onboardingStepCount(MAY_NOT_LIST)).toBe(4);
    expect(onboardingStepsFor(MAY_NOT_LIST).map((s) => s.key)).toEqual(["welcome", "details", "email", "done"]);
    expect(onboardingStepLabel("done", MAY_NOT_LIST)).toBe("04");
    // Nothing between email and the finish: the question is not asked at all.
    expect(nextOnboardingStep("email", MAY_NOT_LIST)).toBe("done");
    // And a listing step has no label, because it is not on their rail.
    expect(onboardingStepLabel("listing", MAY_NOT_LIST)).toBe("");
  });
});

/**
 * 🛑 THE PAYMENT STEP LEADS THE ROUND FOR EVERY MEMBER WHO HAS ONE, card on
 * file or not: the money is what the member came to see.
 *
 * `showsPayment` is the whole condition, so the service holds no ordering
 * opinion (`WizardShape` has no ordering field). The claim that matters is the
 * numbering one: the rail must count honestly in every shape, or a fix for one
 * member's journey is a lie in everybody's.
 */
describe("payment leads the round for everybody who has a payment step", () => {
  const NOTHING_COLLECTS = { mode: "renew", showsPayment: true, mayList: false, listed: false } as const;
  const HAS_A_CARD = { mode: "renew", showsPayment: true, mayList: false, listed: false } as const;

  it("puts the payment step first in the annual round", async () => {
    const { onboardingStepsFor, firstOnboardingStep } = await import("../../src/lib/onboarding-steps.js");
    expect(onboardingStepsFor(NOTHING_COLLECTS).map((s) => s.key)).toEqual(["card", "details", "email", "done"]);
    expect(firstOnboardingStep(NOTHING_COLLECTS)).toBe("card");
  });

  /**
   * 🛑 A member with a card on file walks the same order as everybody else, so
   * the two shapes above are deliberately identical: nothing tells them apart.
   */
  it("puts it first for a member who already has a card too", async () => {
    const { onboardingStepsFor, firstOnboardingStep } = await import("../../src/lib/onboarding-steps.js");
    expect(onboardingStepsFor(HAS_A_CARD).map((s) => s.key)).toEqual(["card", "details", "email", "done"]);
    expect(firstOnboardingStep(HAS_A_CARD)).toBe("card");
  });

  /**
   * 🛑 AFTER THE INTRODUCTION, NEVER BEFORE IT. A migrated member's first screen
   * is the one telling them what this platform is, and it asks for nothing: a
   * request for a card before a word of introduction is the wrong way round.
   * See `intro` on the welcome step.
   */
  it("goes after the cut-over's welcome step, not in front of it", async () => {
    const { onboardingStepsFor } = await import("../../src/lib/onboarding-steps.js");
    const cutOver = { ...NOTHING_COLLECTS, mode: "welcome" } as const;
    expect(onboardingStepsFor(cutOver).map((s) => s.key)).toEqual(["welcome", "card", "details", "email", "done"]);
  });

  /**
   * 🛑 THE PAYMENT STEP IS 01 AND THE DETAILS ARE 02, IN EVERY BILLED SHAPE. Each
   * is its own group, because they are not related, and the payment step comes
   * first for everybody. So there are no letters, and therefore no lonely half of
   * a group, anywhere in the rail.
   */
  it("numbers the payment step 01 and the details 02, whether or not a card is on file", async () => {
    const { onboardingStepCount, onboardingStepLabel, onboardingStepsFor } = await import("../../src/lib/onboarding-steps.js");
    expect(onboardingStepCount(NOTHING_COLLECTS)).toBe(onboardingStepCount(HAS_A_CARD));

    for (const shape of [NOTHING_COLLECTS, HAS_A_CARD]) {
      expect(onboardingStepLabel("card", shape)).toBe("01");
      expect(onboardingStepLabel("details", shape)).toBe("02");
      for (const step of onboardingStepsFor(shape)) {
        expect(onboardingStepLabel(step.key, shape), `${step.key} still carries a letter`).toMatch(/^\d\d$/);
      }
    }
  });

  /**
   * 🛑 ONE FEWER NUMBER, NOT A HOLE. A member with no payment step does not read
   * 01, 02, 04, 05: `onboardingStepLabel` numbers by the group's POSITION in this
   * member's own list, so their rail simply counts from one and stops one
   * earlier — the same thing that happens to a tier with no listing.
   */
  it("gives a member with no payment step one fewer number, and no gap in them", async () => {
    const { onboardingStepCount, onboardingStepLabel, onboardingStepsFor } = await import("../../src/lib/onboarding-steps.js");
    const lifeMember = { mode: "renew", showsPayment: false, mayList: false, listed: false } as const;

    expect(onboardingStepCount(lifeMember)).toBe(onboardingStepCount(HAS_A_CARD) - 1);
    expect(onboardingStepsFor(lifeMember).map((s) => onboardingStepLabel(s.key, lifeMember))).toEqual(["01", "02", "03"]);
  });

  /**
   * 🛑 AND THE PRICE QUESTION IS ITS OWN NUMBER TOO, for the same reason: it is
   * not part of checking your details either. A student ending a free year is
   * the shape that walks all three in a row.
   *
   * Safe to number because the step does NOT vanish when it is answered —
   * `wizardShapeFor` keeps `studentCheckDue` true for the rest of the cycle,
   * precisely so that answering cannot shift the rail under the member.
   */
  it("numbers the price question, the payment and the details separately for a student", async () => {
    const { onboardingStepLabel, onboardingStepsFor } = await import("../../src/lib/onboarding-steps.js");
    const freeYearEnding = { ...NOTHING_COLLECTS, studentCheckDue: true } as const;

    expect(onboardingStepsFor(freeYearEnding).map((s) => [s.key, onboardingStepLabel(s.key, freeYearEnding)])).toEqual([
      ["training", "01"],
      ["card", "02"],
      ["details", "03"],
      ["email", "04"],
      ["done", "05"],
    ]);
  });

  /**
   * 🛑 "WHAT COMES NEXT" IS ASKED OF THE JOURNEY THEY ARE ON. In canonical order
   * the step after `card` is `email`, but with the payment step leading, this
   * member has their whole journey still in front of them. Posting the payment
   * step must not carry them past their own details.
   */
  it("continues from the payment step into the rest of the round, not past it", async () => {
    const { nextWalkableStep, previousOnboardingStep } = await import("../../src/lib/onboarding-steps.js");
    expect(nextWalkableStep("card", NOTHING_COLLECTS)).toBe("details");
    expect(nextWalkableStep("details", NOTHING_COLLECTS)).toBe("email");
    expect(previousOnboardingStep("details", NOTHING_COLLECTS)).toBe("card");
  });

  /**
   * 🛑 THE HOIST CANNOT INVENT A STEP. `showsPayment` decides whether the member
   * has one at all, and it is the ONLY thing `orderedSteps` consults. A life
   * member is asked for nothing and their round still opens on their details.
   */
  it("leaves the canonical order alone for a member who has no payment step", async () => {
    const { onboardingStepsFor, firstOnboardingStep } = await import("../../src/lib/onboarding-steps.js");
    const lifeMember = { mode: "renew", showsPayment: false, mayList: false, listed: false } as const;
    expect(onboardingStepsFor(lifeMember).map((s) => s.key)).toEqual(["details", "email", "done"]);
    expect(firstOnboardingStep(lifeMember)).toBe("details");
  });
});

/**
 * 🛑 THE MEMBERSHIP SURVEY HAS ITS OWN RAIL ENTRY. The rail's one standing rule
 * is that its label and the page's heading say the same thing, so the survey,
 * a page of its own, needs an entry to say it with.
 *
 * It is NOT a step: it has no address of its own, sharing the finish step's as
 * the second of three pages that URL renders. So it is not in
 * `ONBOARDING_STEPS`, does not move `onboardingStepCount`, and takes the number
 * that follows the last of them.
 */
describe("the membership survey's rail entry", () => {
  it("is numbered one past the last step, and moves with the count", async () => {
    const { onboardingStepCount, surveyRailNumber } = await import("../../src/lib/onboarding-steps.js");
    const student = { mode: "renew", showsPayment: true, mayList: false, listed: false, surveyDue: true } as const;
    const lifeMember = { mode: "renew", showsPayment: false, mayList: false, listed: false, surveyDue: true } as const;

    expect(onboardingStepCount(student)).toBe(4);
    expect(surveyRailNumber(student)).toBe("05");
    // One fewer numbered step, so the survey counts one lower too — the entry
    // follows the steps rather than sitting at a fixed number.
    expect(onboardingStepCount(lifeMember)).toBe(3);
    expect(surveyRailNumber(lifeMember)).toBe("04");
  });

  /**
   * 🛑 IT COSTS THE STEPS NOTHING. The survey is drawn beside them and counted
   * after them, so adding the entry must not renumber a single step or change
   * what "Step n of m" reports — the defect every comment in this file is
   * written against.
   */
  it("changes no step's own number or count", async () => {
    const { onboardingStepCount, onboardingStepLabel, onboardingStepsFor } = await import("../../src/lib/onboarding-steps.js");
    const base = { mode: "renew", showsPayment: true, mayList: false, listed: false } as const;
    const withSurvey = { ...base, surveyDue: true } as const;

    expect(onboardingStepCount(withSurvey)).toBe(onboardingStepCount(base));
    expect(onboardingStepsFor(withSurvey).map((s) => s.key)).toEqual(onboardingStepsFor(base).map((s) => s.key));
    for (const step of onboardingStepsFor(base)) {
      expect(onboardingStepLabel(step.key, withSurvey), step.key).toBe(onboardingStepLabel(step.key, base));
    }
  });
});
