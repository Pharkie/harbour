import { expect, test } from "@playwright/test";

import { loginAsAdmin } from "./_auth";

// With a finger a chip's × takes a 44px tap (`.chip-x::after`,
// src/styles/global.css), reaching 13px either side of its 18px glyph. The
// name before it stands 13px clear, so a tap on the end of an author's name
// lands on the name, not on the ×, and never removes the author.
//
// Read-only: it opens a seeded article and taps nothing.

test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

test("on a phone, the end of an author's name is not inside the ×'s tap area", async ({ page }) => {
  await loginAsAdmin(page);
  expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), "the context reports a finger").toBe(true);

  const res = await page.request.get("/api/journal");
  expect(res.ok(), `listing articles failed: ${res.status()}`).toBe(true);
  // A seeded article with an author (src/db/seed-journal.ts).
  const { articles } = (await res.json()) as { articles: { id: string; title: string }[] };
  const article = articles.find((a) => a.title === "Mourning as a mode of attention");
  expect(article, "the seed has Mourning as a mode of attention").toBeTruthy();

  await page.goto(`/admin/journal/${article!.id}`);
  const remove = page.getByRole("button", { name: /^Remove / }).first();
  await expect(remove, "the article has an author pill").toBeVisible();
  await remove.scrollIntoViewIfNeeded();

  const probe = await remove.evaluate((x) => {
    const chip = x.closest(".chip")!;
    // The last character of the pill's text before the ×.
    const walker = document.createTreeWalker(chip, NodeFilter.SHOW_TEXT);
    let last: Text | null = null;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!x.contains(n) && n.textContent!.trim()) last = n as Text;
    }
    const text = last!.textContent!.trimEnd();
    const range = document.createRange();
    range.setStart(last!, text.length - 1);
    range.setEnd(last!, text.length);
    const r = range.getBoundingClientRect();
    const px = r.left + r.width / 2;
    const py = r.top + r.height / 2;
    const hit = document.elementFromPoint(px, py);
    const xb = x.getBoundingClientRect();
    const reach = document.elementFromPoint(xb.left + xb.width / 2, xb.bottom + 8);
    return { onX: !!hit && x.contains(hit), xReaches: !!reach && x.contains(reach) };
  });
  expect(probe.onX, "a tap on the last letter of the name reaches the ×").toBe(false);
  expect(probe.xReaches, "the × keeps its 44px tap area: 8px below its glyph").toBe(true);
});
