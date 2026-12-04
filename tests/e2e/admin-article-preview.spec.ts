import { expect, test } from "@playwright/test";

import { loginAsAdmin } from "./_auth";

// The article editor's Live preview: the draft rendered in a srcdoc frame.
//
// 🛑 THE FRAME RUNS UNDER THE ADMIN PAGE'S CSP. A srcdoc document inherits its
// parent's policy, and in the production build that policy's `style-src` is a
// list of hashes, so the preview's own `<style>` renders only while its hash is
// on the admin page. Refused, the preview is browser defaults: Times on white.
// The dev server sends no `style-src`, so only the gate's production build can
// fail this; that is where it runs.
//
// Read-only: it opens a seeded article and writes nothing.

test("the live preview renders the article in its own typography, with nothing refused", async ({ page }) => {
  const refused: string[] = [];
  page.on("console", (m) => {
    if (/content security policy|refused to (load|apply)/i.test(m.text())) refused.push(m.text());
  });
  await loginAsAdmin(page);

  const res = await page.request.get("/api/journal");
  expect(res.ok(), `listing articles failed: ${res.status()}`).toBe(true);
  const article = ((await res.json()) as { articles: { id: string; title: string }[] }).articles.find((a) => a.title.trim());
  expect(article, "the seed has no titled article to preview").toBeTruthy();

  await page.goto(`/admin/journal/${article!.id}`);
  const frame = page.frameLocator('iframe[title="Article preview"]');
  await expect(frame.locator("h1"), "the preview painted the article").toHaveText(article!.title.trim(), { timeout: 15000 });
  await expect
    .poll(() => frame.locator("h1").evaluate((el) => getComputedStyle(el).fontFamily), {
      message: "the preview's own stylesheet applied (a refused one leaves the browser's Times)",
    })
    .toMatch(/^"?Lora/);
  expect(refused).toEqual([]);
  // Same-origin, as the email previews are: Brave's shields treat an opaque
  // origin's loads as third-party and can blank the pane. And never
  // allow-scripts, which beside allow-same-origin would undo the sandbox.
  await expect(page.locator('iframe[title="Article preview"]')).toHaveAttribute("sandbox", "allow-same-origin");
});
