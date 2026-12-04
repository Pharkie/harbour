import { expect, test } from "@playwright/test";

import { loginAsAutoRenewer, loginAsLifeMember } from "./_auth.js";
import { AUTO_RENEWER_EMAIL, LIFE_EMAIL, resetWizardRecord } from "./_wizard-record.js";

/**
 * THE WIZARD REACHING COMPLETION: Submit, then the Membership survey, then the
 * confirmation. One URL renders the three pages in order, and nothing says the
 * journey is complete until the survey is settled (answered or skipped), which
 * is recorded for the cycle.
 *
 * 🛑 THE PRECONDITION IS "NOT SUBMITTED, NOT ASKED THIS CYCLE", and each test
 * makes it: `resetWizardRecord` at the start and again in a `finally`, so the
 * Submit is always on the page and the survey always follows it, whatever an
 * earlier spec in the shard did with the same login:
 *
 *   · `renew-auto@`  the annual round, and Skip.
 *   · `life@`        the cut-over journey, and Send.
 *
 * Which answers are kept (a describe box only beside its own option) and that
 * the survey is asked once a cycle are pinned in
 * equality-monitoring.integration and equality-once-a-cycle.integration.
 */

const SURVEY = "[data-equality-survey]";
const ONWARD = "[data-wizard-explore]";
/** The last numbered step's rail entry: "Submit", or ✓ and "Renewal complete". */
const RAIL_DONE = '[data-rail-step="done"]';
/** The survey's own rail entry, present while the survey is still due. */
const RAIL_SURVEY = "[data-rail-survey]";

test("the annual round: Submit leads to the survey, and Skip settles it and completes the round", async ({ page }) => {
  await resetWizardRecord(AUTO_RENEWER_EMAIL);
  try {
    await loginAsAutoRenewer(page);
    await page.goto("/renew/step/done");
    const submit = page.getByRole("button", { name: "Submit", exact: true });
    await expect(submit, "a round not yet submitted offers the Submit").toBeVisible();
    await submit.click();

    // The round is recorded, but the page asks for something, so nothing on it
    // (heading or rail) says the journey is over.
    await expect(page.getByRole("heading", { name: "Membership survey", level: 1 })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Renewal complete" })).toHaveCount(0);
    await expect(page.locator(RAIL_DONE), "no tick beside a page of unanswered questions").not.toContainText("✓");
    await expect(page.locator(RAIL_SURVEY)).toHaveAttribute("aria-current", "step");
    await expect(page.locator(SURVEY)).toBeVisible();
    await expect(page.locator(ONWARD), "nothing leaves the survey but its own two buttons").toHaveCount(0);

    await page.getByRole("button", { name: /^Skip this/ }).click();
    await expect(page).toHaveURL(/\/renew\/step\/done/);
    await expect(page.getByRole("heading", { name: "Renewal complete", level: 1 })).toBeVisible();
    await expect(page.locator(RAIL_DONE)).toContainText("✓");
    await expect(page.locator(RAIL_SURVEY), "a settled survey leaves the rail").toHaveCount(0);
    await expect(page.locator(`${ONWARD} a`), "the onward journey is the Explore button").toHaveCount(1);

    // The record, not the response: coming back cold finds the same answer.
    await page.goto("/renew/step/done");
    await expect(page.locator(SURVEY), "a skip is recorded for the cycle").toHaveCount(0);
    await expect(page.locator(`${ONWARD} a`)).toHaveCount(1);
  } finally {
    await resetWizardRecord(AUTO_RENEWER_EMAIL);
  }
});

test("the cut-over journey: details filled, Submit, and Send settles the survey", async ({ page }) => {
  await resetWizardRecord(LIFE_EMAIL);
  try {
    await loginAsLifeMember(page);

    // The life member's address is blanked and restored by other specs and the
    // review shoot, so the details step is filled here, through the form. The
    // country goes through the combobox, which hides the native select.
    await page.goto("/welcome/step/details");
    await page.locator('input[name="address"]').fill("14 Hollin Row");
    await page.locator('input[name="town"]').fill("London");
    await page.locator('input[name="postcode"]').fill("KX4 7HR");
    await page.locator("[data-country-input]").fill("United Kingdom");
    await page.locator('[data-country-listbox] [role="option"]').first().click();
    await page.getByRole("button", { name: "Confirm and continue" }).click();
    await page.waitForLoadState("networkidle").catch(() => {});

    await page.goto("/welcome/step/done");
    const submit = page.getByRole("button", { name: "Submit", exact: true });
    await expect(submit, "a journey not yet submitted offers the Submit").toBeVisible();
    await submit.click();

    const survey = page.locator(SURVEY);
    await expect(
      survey,
      "the cut-over journey must be completable once the details step is filled in; anything still open is listed on the page naming the step that fixes it",
    ).toBeVisible();
    await expect(page.getByRole("heading", { name: "Setup complete" }), "the confirmation waits for the survey").toHaveCount(0);

    // One answer is a submission.
    await survey.getByRole("radio", { name: "Prefer not to say" }).first().check();
    await page.getByRole("button", { name: "Send my answers", exact: true }).click();

    await expect(page).toHaveURL(/\/welcome\/step\/done/);
    await expect(page.getByRole("heading", { name: "Setup complete", level: 1 })).toBeVisible();
    await expect(page.locator(RAIL_DONE)).toContainText("✓");
    await expect(page.locator(SURVEY), "an answered survey is not asked again this cycle").toHaveCount(0);
    await expect(page.locator(`${ONWARD} a`)).toHaveCount(1);
  } finally {
    await resetWizardRecord(LIFE_EMAIL);
  }
});
