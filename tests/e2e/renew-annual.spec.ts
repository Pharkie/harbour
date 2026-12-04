import { expect, test } from "@playwright/test";

import {
  clearRequiredAction,
  loginAsAutoRenewer,
  loginAsFinishingStudent,
  loginAsFreeYearEndingMember,
  loginAsLifeMember,
  loginAsMember,
  loginAsQualifiedMember,
} from "./_auth.js";
import { putBackOnTheStudentRate } from "./_fixtures.js";
import { AUTO_RENEWER_EMAIL, resetWizardRecord } from "./_wizard-record.js";

/**
 * `/renew` — the member wizard's ANNUAL mode.
 *
 * 🛑 ONE WIZARD, TWO MODES. The cut-over journey at `/welcome/step/…` is the
 * same steps, the same rail and the same service; these assertions are about
 * what the second mode does DIFFERENTLY. The cut-over journey is walked in
 * `wizard-completion.spec.ts`.
 *
 * 🛑 AND WHY THE FLOW EXISTS AT ALL. Every reminder is dated off something the
 * individual member owns, never sent to every active member on one morning, and
 * this is where the per-member reminders land — so "which cycle is this?" is
 * asserted here rather than assumed.
 */

test("the annual round has no welcome step, and numbers what is left from one", async ({ page }) => {
  await loginAsQualifiedMember(page);
  await page.goto("/renew");
  // 🛑 ASSERTED AS "INTO THE FLOW", NOT AS A NAMED STEP. `/renew` is an entry
  // point and it RESUMES: a member who stopped at the listing question last
  // week is put back there, which is the feature. Naming `details` here would
  // pass once and then fail on every run afterwards, against a member this
  // file's later tests have moved — the spec's precondition, not the wizard.
  await expect(page).toHaveURL(/\/renew\/step\//);

  // The rail itself is what this test is about, so go to a step it owns.
  await page.goto("/renew/step/details");

  // 🛑 THE RAIL MUST NOT PROMISE A STEP THAT IS NOT THERE. The cut-over's group
  // 1 is the welcome, and a member at their fourth renewal has seen the platform
  // introduced three times — so the annual rail starts at "Check we hold the right details"
  // and that step is 01, not 02. Reading `step.group` would print 02.
  await expect(page.getByRole("heading", { name: "Check we hold the right details" })).toBeVisible();
  await expect(page.getByText("Welcome", { exact: true })).toHaveCount(0);

  // 🛑 THE FIRST NUMBER IS A ONE. The number is the group's POSITION among the
  // steps this member walks, not its `group` field — and the annual round has no
  // group 1 at all, so reading the field would print "02" here and call it a
  // five-step wizard.
  //
  // 🛑 AND WHICH STEP WEARS IT IS NOT WHAT THIS TEST IS ABOUT. The payment step
  // leads for every member who has one, so this member's first entry is "Your
  // renewal" and a life member's is "Check we hold the right details". The claim made here is
  // about the NUMBERING rather than about which step is first, which is why the
  // assertion is a pattern and not a step name, and why a change to the step
  // order does not rewrite this test.
  //
  // The pattern still admits a letter because Find a therapist's pages are
  // 4a/4b/4c and a future group could lead; what it refuses is a first entry
  // numbered anything but one. The payment step is a number of its own, so this
  // member's first entry reads "01".
  const firstNumber = page.locator("nav[aria-label='Your progress'] .kicker").first();
  await expect(firstNumber).toHaveText(/^(01|1[a-z])$/);
});

test("an auto-renewer is shown what is about to be taken, and from which card", async ({ page }) => {
  await loginAsAutoRenewer(page);
  await page.goto("/renew/step/card");

  // 🛑 A CONFIRMATION, NOT A PURCHASE. This is the member the CUT-OVER steps
  // over entirely — `ownCardPrompt` answers `needed: false` for anyone with a
  // card — and in the annual round they are the main case. The four facts are
  // rows, not a paragraph.
  await expect(page.getByText("UK member")).toBeVisible();
  await expect(page.getByText("£50 a year")).toBeVisible();
  await expect(page.getByText("Visa ending 4242")).toBeVisible();
  // 🛑 A LINK, NOT A BUTTON, AND IT SAYS THE SAME AS EVERY OTHER STEP'S PRIMARY.
  // A second wording of one promise does not belong on the one step where a
  // member is agreeing to a charge and most wants the control to look familiar.
  await expect(page.getByRole("link", { name: "Confirm and continue" })).toBeVisible();
  // They can replace it without being made to look like they are buying again.
  await expect(page.getByRole("button", { name: "Use a different card" })).toBeVisible();
  // And nothing here asks for a card they already have.
  await expect(page.getByRole("button", { name: "Add a payment card" })).toHaveCount(0);
});

/**
 * 🛑 WHERE THE ROUND STARTS: THE SAME PLACE FOR EVERYBODY WHO PAYS. There is
 * no point filling out the rest unless the member is going to renew by paying,
 * and that holds with a card on file too, so the payment step leads for every
 * billed member. The only step that may precede it is the question that sets
 * its price.
 *
 * 🛑 ASSERTED ON THE RAIL, NOT BY VISITING `/renew`, and the first test in this
 * file already says why: the entry point RESUMES, so a member who has been
 * anywhere in an earlier spec arrives back where they stopped rather than at
 * their first step. Naming a step in a `/renew` assertion passes once against a
 * given database and fails on every run afterwards. The rail IS the member's
 * ordered list, it is on every step, and it survives a resume point — so it is
 * the honest place to make a claim about ordering. The entry point's own
 * behaviour on a member with no resume point is
 * `wizard-money-and-listing.integration.test.ts`, where the rows are fresh.
 */
test("a member with nothing to collect their renewal leads with the payment step", async ({ page }) => {
  await loginAsQualifiedMember(page);
  // Manual, no card, no subscription — the commonest shape there is, and the one
  // that would otherwise fill in five screens before being told it could not
  // submit.
  await page.goto("/renew/step/details");

  const rail = page.locator("[data-wizard-rail] a");
  await expect(rail.nth(0)).toHaveAttribute("href", "/renew/step/card");
  // 🛑 AND THE DETAILS STEP FOLLOWS IT RATHER THAN LEAVING. Leading the round
  // reorders the steps and costs the rail none of them. Asserted as the pair rather
  // than as a COUNT: an earlier spec in the same run can opt this member into
  // Find a therapist, which legitimately adds two rail entries.
  await expect(rail.nth(1)).toHaveAttribute("href", "/renew/step/details");
  await expect(page.locator("[data-wizard-rail] [data-rail-step='card']")).toHaveText(/Your renewal/);
});

test("an auto-renewer with a card leads with the payment step too", async ({ page }) => {
  await loginAsAutoRenewer(page);
  await page.goto("/renew/step/details");

  // 🛑 A CARD ON FILE DOES NOT MOVE THE PAYMENT STEP. For this member the step
  // is a confirmation, not a purchase, but confirming what is about to leave
  // your account is still the FIRST thing every billed member is shown, whether
  // or not anything needs arranging — and this is the shape that matters most,
  // because after cut-over it is most of the membership.
  const rail = page.locator("[data-wizard-rail] a");
  await expect(rail.nth(0)).toHaveAttribute("href", "/renew/step/card");
  await expect(rail.nth(1)).toHaveAttribute("href", "/renew/step/details");
  await expect(page.locator("[data-wizard-rail] [data-rail-step='card'] .kicker")).toHaveText("01");
});

/**
 * 🛑 THE ONE QUESTION THAT STILL COMES FIRST. A member ending a granted free
 * year has nothing collecting them AND a rate that changes if they say they have
 * finished training — so charging before that answer would take last year's
 * student rate, which is what the step order prevents. They answer one
 * question, then meet the money.
 */
test("a member ending a free year answers the price question, then meets the money", async ({ page }) => {
  await loginAsFreeYearEndingMember(page);
  await page.goto("/renew/step/details");

  const rail = page.locator("[data-wizard-rail] a");
  await expect(rail.nth(0)).toHaveAttribute("href", "/renew/step/training");
  await expect(rail.nth(1)).toHaveAttribute("href", "/renew/step/card");
  await expect(rail.nth(2)).toHaveAttribute("href", "/renew/step/details");
});

/**
 * 🛑 THE CENTREPIECE. A student who says "I have finished, move me to UK
 * member" is charged the new rate by the renewal, in their own journey. The
 * answer `answerStudentCheck` writes (`student_still_training`,
 * `student_next_tier_id`) must be READ by the renewal: an answer nothing reads
 * renews them at the student rate for as long as they go on giving it, unless
 * the office moves them by hand.
 */
test("a student who says they have finished moves tier, and the next screen charges the new rate", async ({ page, browser }) => {
  // 🛑 THE TEST ARRANGES ITS OWN PRECONDITION, because it is the one test here
  // that CHANGES the fixture: it moves Tomas onto the UK rate, and a second run
  // would then find a UK member with no still-training question to answer. Put
  // back through the office's own route, not by reaching into the database.
  await putBackOnTheStudentRate(browser);

  await loginAsFinishingStudent(page);
  await page.goto("/renew/step/training");

  await expect(page.getByRole("heading", { name: "Are you still in training?" })).toBeVisible();
  // The rate they are on now, stated once, above the controls.
  await expect(page.getByText(/Student member rate/)).toBeVisible();

  // 🛑 THE RAIL MUST NOT LOSE THIS STEP WHEN IT IS ANSWERED. Saying "I have
  // finished" moves the member onto a tier that does not ask the question, so a
  // rail recomputed from the new tier drops the step and slides "Your renewal"
  // up under somebody who has just pressed a button on it. Every assertion about
  // the page's CONTENT passes while that happens, which is why the numbers are
  // asserted. The question is its own numbered step, so losing it would take a
  // whole number out of the rail and renumber everything behind it.
  //
  // 🛑 ASSERTED PER STEP, NOT AS A PREFIX OF THE RAIL. There are TWO entries
  // past the inserted Find a therapist group (the finish and the membership
  // survey's own entry), so comparing all but the last entry would take the
  // finish's ✓ into the compared prefix and report a step going missing when
  // nothing had. Naming the steps whose numbers must not move says what the
  // test is about and cannot be broken by an entry arriving at the end of the
  // rail.
  const numberOf = async (key: string): Promise<string> =>
    page.locator(`[data-wizard-rail] [data-rail-step='${key}'] .kicker`).innerText();
  const before = {
    training: await numberOf("training"),
    card: await numberOf("card"),
    details: await numberOf("details"),
    email: await numberOf("email"),
  };
  expect(before, "the question leads, then the money").toMatchObject({ training: "01", card: "02" });

  await page.getByRole("radio", { name: /No, I’ve finished/ }).check();
  await page.getByRole("radio", { name: /UK member/ }).check();
  await page.getByRole("button", { name: "Confirm and continue" }).click();

  // 🛑 THE QUESTION COMES BEFORE THE MONEY, so the next step is the payment one
  // and it has to quote the NEW tier. If the order were reversed this would
  // still say £35.
  await page.waitForURL(/\/renew\/step\/card$/);
  await expect(page.getByText("UK member")).toBeVisible();
  await expect(page.getByText("£50 a year")).toBeVisible();

  // The still-training step is still on the rail, and every step up to and
  // including the email preferences still carries the number it carried a moment
  // ago. Qualifying DOES add the Find a therapist group — they may list
  // themselves now, which is a real gain and not a step going missing — and it
  // is inserted after these four, so none of them may move.
  const after = {
    training: await numberOf("training"),
    card: await numberOf("card"),
    details: await numberOf("details"),
    email: await numberOf("email"),
  };
  expect(after, "the rail moved under a member who had just pressed a button").toEqual(before);
  await expect(page.getByText("Are you still in training?")).toBeVisible();

  // 🛑 AND IT SAYS WHAT CHANGED. This is the one place in the flow where
  // somebody is charged MORE than last year, and a member who does not
  // understand why treats it as an error. The "Was" row is read from the
  // provenance `membership_tier_changes` wrote, not inferred from the answer.
  await expect(page.getByText("Was")).toBeVisible();
  await expect(page.getByText(/Student member, £35 a year/)).toBeVisible();

  // The move is real, not a display: their account says so too.
  //
  // 🛑 THE FUNNEL HAS TO BE LET GO OF FIRST, and only here. This member is due,
  // so every page outside the wizard answers with a redirect back into it —
  // `/account` included. `clearRequiredAction` confirms the cycle, which is a
  // one-way door for the rest of the run, so it is spent at the one point a
  // test genuinely needs to leave the wizard rather than in the login helper,
  // where it would cost every other spec the same fixture's due state.
  await clearRequiredAction(page);
  await page.goto("/account");
  await expect(page.getByText("UK member").first()).toBeVisible();
});

/**
 * 🛑 THE FREE FIRST YEAR IS OFF IN THE SEED, and the wizard handles it anyway.
 * So this walks the case with nobody in it: the TIER's tick-box stays clear and
 * nothing here touches it, and the granted year is a fact about one seeded
 * MEMBERSHIP, the freeyear-ending@ fixture's.
 */
test("a student ending a granted free year is asked for their first card, at the real rate", async ({ page }) => {
  await loginAsFreeYearEndingMember(page);
  await page.goto("/renew/step/card");

  // Model (ii): no Stripe object at all during the free year, so there is no
  // card to confirm and the ask is the primary control. Year two is the first
  // time money is mentioned to this member.
  await expect(page.getByRole("button", { name: "Add a payment card" })).toBeVisible();
  await expect(page.getByText("Visa ending")).toHaveCount(0);
  // The real price, not the free year's nothing.
  await expect(page.getByText("£35 a year")).toBeVisible();
  // And nothing here claims a renewal is coming: without a card it will not.
  await expect(page.getByRole("link", { name: "Confirm and continue" })).toHaveCount(0);
});

test("a life member walks every other step and is never asked for money", async ({ page }) => {
  await loginAsLifeMember(page);
  await page.goto("/renew");
  // Into the flow, not at a named step — /renew resumes (see the first test).
  await expect(page).toHaveURL(/\/renew\/step\//);
  await page.goto("/renew/step/details");

  // 🛑 THEY GO THROUGH IT TOO, with no payment required: they still confirm
  // their contact details and their Find a therapist listing like anyone else.
  await expect(page.getByRole("heading", { name: "Check we hold the right details" })).toBeVisible();

  // No payment step anywhere in their rail, and no hole where it would have been.
  await expect(page.getByText("Your renewal")).toHaveCount(0);
  await page.goto("/renew/step/card");
  await expect(page, "a life member asking for the payment step is stepped past it").not.toHaveURL(/\/renew\/step\/card$/);

  // The rail numbers one to four with nothing missing: details, email, Find a
  // therapist, Submit. The membership survey is not a STEP — it is a page on the
  // far side of the Submit — so a life member's annual round is four numbered
  // steps.
  //
  // 🛑 COUNTED AS STEPS, NOT AS RAIL LINKS. The survey has an entry of its own
  // in the rail, so the link count can be five for a four-step round — which is
  // exactly the confusion this assertion exists to catch, and would read as the
  // payment step creeping back in. Only `data-rail-step` entries are counted.
  await page.goto("/renew/step/done");
  await expect(page.getByRole("heading", { name: "Submit" })).toBeVisible();
  //
  // 🛑 AND THE SURVEY'S OWN ENTRY IS EXCLUDED RATHER THAN COUNTED, because
  // whether it is there at all depends on whether this fixture has been asked
  // this cycle — which is a fact another spec owns. Asserting it here would be a
  // claim about run order wearing the clothes of a claim about the rail. Its
  // number is proved in `onboarding-markup.test.ts`, and its presence while
  // the survey is due in `wizard-completion.spec.ts`, which arranges that state
  // itself.
  const railSteps = page.locator("[data-wizard-rail] a[data-rail-step]");
  await expect(railSteps).toHaveCount(4);
  await expect(railSteps.locator(".kicker")).toHaveText(["01", "02", "03", "04"]);
});

test("a member on a tier that carries no listing is not asked the listing question", async ({ page }) => {
  // The seeded student's tier carries no Find a therapist listing (a student
  // may not list themselves until qualified), and the rule holds in this mode
  // exactly as in the cut-over.
  await loginAsMember(page);
  await page.goto("/renew/step/listing");
  await expect(page).not.toHaveURL(/\/renew\/step\/listing$/);
  await expect(page.getByText("Include in Find a therapist?")).toHaveCount(0);
});

test("declining a listing skips its two pages, in this mode too", async ({ page }) => {
  await loginAsQualifiedMember(page);
  await page.goto("/renew/step/listing");
  await expect(page.getByRole("heading", { name: "Include in Find a therapist?" })).toBeVisible();

  // "No" — and the two pages behind a yes are not merely hidden, they are not
  // in the journey, so asking for one lands past them.
  //
  // 🛑 A RADIO AND A SAVE BUTTON, not two submits, so choosing and committing
  // are two acts: a member already listed is not made to press "Yes" to say what
  // their record already says, and this step behaves like every other step in
  // the journey. An absent submitter is not read as an explicit "No" that drops
  // the whole of Find a therapist either — see LISTING_SUBMITTED_FIELD.
  await page.getByRole("radio", { name: "No, keep me out of Find a therapist" }).check();
  await page.getByRole("button", { name: "Confirm and continue" }).click();
  await page.waitForURL(/\/renew\/step\/done$/);

  await page.goto("/renew/step/listing-about");
  await expect(page).not.toHaveURL(/listing-about$/);
});

test("finishing records the cycle, and coming back does not ask again", async ({ page }) => {
  // 🛑 THE ROUND STARTS UNRECORDED, BECAUSE THIS TEST MAKES IT SO. A recorded
  // cycle is one-way, and other specs in the shard finish this member's round
  // too, so the record is put back as the seed leaves it before the walk and
  // again afterwards.
  await resetWizardRecord(AUTO_RENEWER_EMAIL);
  try {
    await loginAsAutoRenewer(page);
    await page.goto("/renew/step/done");

    // 🛑 ONE PRESS. "Submit" records the cycle and stays on the step to say so.
    // The step draws the button whenever the cycle is open, and lists beside it
    // any reason it cannot succeed, so an open cycle with no Submit is a defect.
    //
    // 🛑 NOTHING AFTER THE PRESS LEAVES. The recorded page is the membership
    // survey until the member answers or skips it, and the onward journey after
    // that, so nothing here clicks again: answering and skipping are
    // wizard-completion.spec.ts's subject.
    const submit = page.getByRole("button", { name: "Submit", exact: true });
    await expect(submit, "an unrecorded round offers the Submit").toBeVisible();
    await submit.click();
    await expect(page, "the submit records the cycle and stays on the step").toHaveURL(/\/renew\/step\/done/);
    await expect(page.getByRole("heading", { name: "Membership survey", level: 1 }), "the recorded round asks the survey next").toBeVisible();

    // 🛑 THE POINT OF THE PER-CYCLE ROW. A member who confirmed last week and
    // follows the reminder link again must not be walked silently round a journey
    // they have finished — that is how somebody decides the site lost their
    // answers. /renew says so and offers the way back in.
    await page.goto("/renew");
    await expect(page).toHaveURL(/\/renew$/);
    await expect(page.getByRole("heading", { name: /That’s done for this year/ })).toBeVisible();
    await expect(page.getByRole("link", { name: /Go through it again/ })).toBeVisible();
  } finally {
    await resetWizardRecord(AUTO_RENEWER_EMAIL);
  }
});

// A phone is a finger: the rail's 44px rows are the coarse pointer's
// (ds/space.html, Density), so the context has touch.
test.describe("on a phone", () => {
  test.use({ hasTouch: true });

  test("the annual round works at 390px", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginAsAutoRenewer(page);
    await page.goto("/renew/step/card");
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), "the context reports a finger").toBe(true);

    // Below `md` the rail wraps above the step, every entry on screen and the
    // current one marked, which is what tells a phone reader how much is left.
    await expect(page.locator("[data-wizard-rail] [data-rail-step='card'][aria-current='step']")).toBeVisible();
    await expect(page.getByText("Visa ending 4242")).toBeVisible();

    // Every rail entry is a 44px target with a finger (ds/principles.html).
    const heights = await page.locator("[data-wizard-rail] a").evaluateAll((links) => links.map((a) => a.getBoundingClientRect().height));
    expect(Math.min(...heights), "a rail link is under 44px at 390px").toBeGreaterThanOrEqual(44);

    // 🛑 THE PAGE MUST NOT SCROLL SIDEWAYS. A fractional grid squeezes rather than
    // overflowing, so this is asserted on the document rather than eyeballed.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, "the page scrolls sideways at 390px").toBeLessThanOrEqual(0);
  });
});
