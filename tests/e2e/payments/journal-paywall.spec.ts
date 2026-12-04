import { expect, test } from "@playwright/test";

// THE JOURNAL PAYWALL'S SHOPFRONT, with payments configured.
//
// Nothing here completes a checkout: the key is fake (sk_test_e2e_never_called)
// and no test clicks Buy. What is asserted is what the page OFFERS.

/** Open a paywalled article as a stranger: the state the shopfront is for.
 *  The Access facet lists only paid articles, and the seed holds some. */
async function openPaywalledArticle(page: import("@playwright/test").Page) {
  await page.goto("/journal?access=paywall");
  // 🛑 Scoped to <main>. The section rail renders before it and carries its
  // own /journal/… links, so an unscoped `.first()` clicks "All issues" and
  // lands on the archive, which has no paywall and no article.
  const paywalled = page.locator('main li[data-row]:has(span:text-is("Paid content")) a[href^="/journal/"]');
  await expect(paywalled.first(), "the Access facet lists a paid article").toBeVisible();
  await paywalled.first().click();
  await expect(page.getByRole("heading", { name: /included with membership/i })).toBeVisible();
}

test("with Stripe live the article can actually be bought", async ({ page }) => {
  await openPaywalledArticle(page);

  const buy = page.getByRole("button", { name: /buy this article · £/i });
  await expect(buy).toBeVisible();
  await expect(buy).toBeEnabled();

  await expect(page.getByText(/read it straight away/i)).toBeVisible();
});

test("the two purchase paths are priced separately", async ({ page }) => {
  await openPaywalledArticle(page);

  // Article and whole issue are different things at different prices; a reader
  // choosing between them needs both numbers, not one button.
  // Every seeded article belongs to an issue, so both buttons are always there.
  await expect(page.getByRole("button", { name: /buy this article · £/i })).toBeEnabled();
  await expect(page.getByRole("button", { name: /buy the whole issue.* · £/i })).toBeEnabled();
});
