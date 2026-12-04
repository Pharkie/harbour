import { expect, test, type Page } from "@playwright/test";

import { loginAsFreeYearEndingMember, loginAsQualifiedMember } from "./_auth.js";
import { FREE_YEAR_ENDING_EMAIL, QUALIFIED_EMAIL, resetWizardRecord } from "./_wizard-record.js";

/**
 * THE REQUIRED-ACTION FUNNEL AND THE RENEWAL BANNER.
 *
 * The funnel sends a member who owes the cut-over welcome into it, from
 * whatever page they asked for, and hands them back when they finish. A
 * renewal that is due is NOT an interrupt : "Banner, no
 * redirect"): the member reaches every page, under a banner.
 *
 * 🛑 THE FIXTURES ARE THE TEST. `freeyear-ending@` is twenty days from the end
 * of a granted free year, inside the intro cadence's sixty; `qualified@` is a
 * hundred and twenty days out, clear of every window. One sees the banner and
 * the other does not, and a banner drawn for everybody would pass every
 * assertion about the first member alone.
 *
 * The windows per membership shape, and the proof that every URL the resolver
 * produces is one the funnel leaves alone (no redirect loop), are in
 * tests/unit/required-actions.test.ts and
 * tests/integration/required-actions.integration.test.ts.
 */

const banner = (page: Page) => page.locator("[data-renewal-banner]");

/** The first article in the journal index's current-issue contents. */
async function anArticle(page: Page): Promise<{ href: string; title: string }> {
  await page.goto("/journal");
  const links = page.locator('main [data-toc] a[href^="/journal/"]');
  for (let i = 0; i < (await links.count()); i++) {
    const href = await links.nth(i).getAttribute("href");
    if (href && /^\/journal\/[a-z0-9-]+$/.test(href) && href !== "/journal/issues") {
      return { href, title: (await links.nth(i).innerText()).trim() };
    }
  }
  throw new Error("the journal index must list an article");
}

test("a member whose renewal is due gets the page they asked for, under a banner they can close", async ({ page }) => {
  test.setTimeout(50_000);
  // Arranged here: an unconfirmed cycle, as the seed leaves it.
  await resetWizardRecord(FREE_YEAR_ENDING_EMAIL);
  try {
    await loginAsFreeYearEndingMember(page);
    await expect(page, "signing in with a renewal due is not redirected").toHaveURL(/\/account/);

    // The renewal journey still walks through, with its own opening lines and
    // no banner over it.
    await page.goto("/renew");
    await expect(page).toHaveURL(/\/renew\/step\//);
    await expect(page.getByText(/^Your free year of membership ends on \d{1,2} [A-Z][a-z]+\. Renew now so your membership carries on without a break\.$/)).toBeVisible();
    await expect(banner(page)).toHaveCount(0);

    const { href } = await anArticle(page);
    await page.goto(href);
    await expect(page, "the article, not the renewal wizard").toHaveURL(new RegExp(`${href}$`));
    await expect(banner(page)).toContainText(/^Your free year of membership ends on \d{1,2} [A-Z][a-z]+\./);
    await expect(banner(page).getByRole("link", { name: "Renew" })).toHaveAttribute("href", "/renew");

    // Closed for the rest of the visit…
    await banner(page).getByRole("button", { name: "Close" }).click();
    await expect(banner(page)).toHaveCount(0);
    await page.goto("/events");
    await expect(banner(page), "closed stays closed for the visit").toHaveCount(0);

    // …and back at the next sign-in.
    const origin = new URL(page.url()).origin;
    await page.request.post("/api/auth/logout", { headers: { origin }, maxRedirects: 0 });
    await loginAsFreeYearEndingMember(page);
    await page.goto("/events");
    await expect(banner(page), "a new sign-in shows it again").toBeVisible();
  } finally {
    await resetWizardRecord(FREE_YEAR_ENDING_EMAIL);
  }
});

// The walk comes first, before anything is written: the second half submits the
// journey and settles the survey, from a record arranged as the seed leaves it
// and put back afterwards.
test("a member with nothing due is left alone, and finishing the journey returns them to what they asked for", async ({ page }) => {
  test.setTimeout(50_000);
  await resetWizardRecord(QUALIFIED_EMAIL);
  try {
    await loginAsQualifiedMember(page);

    // Find a therapist writes its shuffle's seed into the address (spec 3), so a
    // `?seed=` is allowed after the path; any other address is a redirect.
    for (const path of ["/journal", "/events", "/account/details", "/find-a-therapist"]) {
      await page.goto(path);
      await expect(page, `${path} must be left alone for a member who owes nothing`).toHaveURL(new RegExp(`${path.replace("/", "\\/")}(\\?seed=[a-z0-9]+)?$`));
      await expect(banner(page), `${path}: no renewal banner for a member with nothing due`).toHaveCount(0);
    }

    // The return target is an article in the journal index's current-issue
    // contents, so the link's name is the title the journal actually holds. Not
    // the side menu or the footer: they name a page by its title, and the Done
    // step names it by its heading.
    const { href, title } = await anArticle(page);

    // Submit, then the membership survey, then the confirmation that carries
    // the return link.
    await page.goto(`/welcome/step/done?next=${href}`);
    await submitThenSkipTheSurvey(page);

    const carryOn = page.getByRole("link", { name: `Continue to ${title}` });
    await expect(carryOn, "the finished Done step must offer a named link back to the waiting return target").toBeVisible();
    await carryOn.click();
    await page.waitForURL(new RegExp(`${href}$`));
  } finally {
    await resetWizardRecord(QUALIFIED_EMAIL);
  }
});

/** Press the finish's Submit and skip the survey it leads to, asserting each. */
async function submitThenSkipTheSurvey(page: Page): Promise<void> {
  const submit = page.getByRole("button", { name: "Submit", exact: true });
  await expect(submit, "a journey not yet submitted offers the Submit").toBeVisible();
  await submit.click();
  await expect(
    page.getByRole("heading", { name: "Membership survey", level: 1 }),
    "Submit records the journey and asks the survey next.\nStill on Submit means `wizardCompleteness` found a gap for this fixture; the page lists it.",
  ).toBeVisible();
  await page.getByRole("button", { name: /^Skip this/ }).click();
}

test("🛑 an off-origin return target is refused: an open redirect here is a phishing tool", async ({ page }) => {
  await resetWizardRecord(QUALIFIED_EMAIL);
  try {
    await loginAsQualifiedMember(page);
    await page.goto("/renew/step/done?next=https://evil.test/steal");

    const returnLink = page.locator("[data-wizard-return]");
    await expect(returnLink, "an external next must never become a return target").toHaveCount(0);
    await submitThenSkipTheSurvey(page);

    await expect(page.locator("[data-wizard-explore] a"), "the Explore button is drawn whatever next= said").toHaveCount(1);
    await expect(returnLink).toHaveCount(0);
  } finally {
    await resetWizardRecord(QUALIFIED_EMAIL);
  }
});
