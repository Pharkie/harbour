import { expect, test, type Page } from "@playwright/test";

import { loginAsAdmin } from "./_auth";

// Archive Checker: the volunteer QA workspace (list / PDF / HTML). A reviewer
// approves an article or reports a problem, and the office sees the report in
// Journal › Articles. Staff and active members only. Assertions are
// data-agnostic: they hold on the dev seed and on the real imported archive.

async function openChecker(page: Page): Promise<void> {
  await loginAsAdmin(page);
  await page.goto("/journal/archive-checker");
  await expect(page.getByRole("heading", { name: "ARCHIVE CHECKER" })).toBeVisible();
  // The worklist has loaded once the progress line renders.
  await expect(page.getByText(/unchecked of \d+/)).toBeVisible();
}

test("gates: signed-out visitors are sent to sign-in", async ({ page }) => {
  await page.goto("/journal/archive-checker");
  await page.waitForURL("**/sign-in?next=/journal/archive-checker");
});

test("approve and report round-trip (A, then R + Ctrl+Enter elsewhere)", async ({ page }) => {
  await openChecker(page);
  // Work on an unchecked article so this run's writes don't fight earlier ones.
  await page.getByRole("group", { name: "Status filters" }).getByRole("button", { name: /Unchecked/ }).click();
  const rows = page.getByRole("list", { name: "Articles" }).getByRole("listitem");
  expect(await rows.count()).toBeGreaterThan(0);
  // What this run takes from the unchecked pool, put back in the `finally` so
  // the pool never empties across local runs.
  const consumed: string[] = [];
  await rows.first().click();
  await expect(page.getByText("HTML VERSION", { exact: true })).toBeVisible();
  consumed.push(new URL(page.url()).searchParams.get("id")!);

  try {
    // Approve via the keyboard; the row leaves the unchecked filter.
    await page.keyboard.press("a");
    await expect(page.getByRole("button", { name: "Approved ✓" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Approved ✓" })).toBeDisabled();

    // Report a problem on the next unchecked article.
    await rows.first().click();
    consumed.push(new URL(page.url()).searchParams.get("id")!);
    await page.getByRole("button", { name: /Report problem/ }).click();
    // Unique per run, and asserted inside the history region: the restored
    // article keeps earlier runs' comments in its history.
    const complaint = `e2e: demo problem report ${Date.now()}`;
    await page.getByLabel("What's wrong?").fill(complaint);
    await page.keyboard.press("ControlOrMeta+Enter");
    const history = page.getByRole("region", { name: "Review history" });
    await expect(history).toBeVisible();
    await expect(history.getByText(complaint)).toBeVisible();
  } finally {
    // A `recheck` decision reads as "unchecked" (services/archive-checker
    // `statusOf`), which is what a reviewer clicking Recheck does.
    for (const articleId of consumed) {
      const r = await page.request.post("/api/archive-checker/reviews", {
        data: { articleId, decision: "recheck", comment: "e2e cleanup: back to unchecked" },
      });
      expect.soft(r.ok(), `article ${articleId} should go back to unchecked`).toBeTruthy();
    }
  }
});

test("admin journal section surfaces the problem queue", async ({ page }) => {
  await loginAsAdmin(page);
  await page.goto("/admin/journal");
  await page.getByRole("tab", { name: /^Articles\b/ }).click();
  // The seed plants one open needs_fix report, so "Has query" appears once the
  // QA dimension loads; filtering to it shows the reported rows.
  await page.getByRole("complementary").getByLabel(/Has query/).check();
  // Each reported row exposes the inline staff actions (the problem queue).
  await expect(page.getByRole("button", { name: "Recheck" }).first()).toBeVisible();
});
