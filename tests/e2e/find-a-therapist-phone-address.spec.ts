import { expect, test } from "@playwright/test";

import { arrangeFatRegister, removeFatRegister } from "./_fat-register";
import { box, countLine, lineText, names, open, optionCount, rows, tick } from "./_fat";

// The phone (docs/find-a-therapist-spec.md, section 7) and the address bar,
// Back and reload (section 8), and the box's ✕ (4.4): the rows of section 10
// marked e2e.

test.beforeAll(arrangeFatRegister);
test.afterAll(removeFatRegister);

test.describe("§7 on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("§10.2 Phone: open Filters, tick nothing: the sheet's button reads Close", async ({ page }) => {
    await page.goto("/find-a-therapist");
    const sheet = page.locator("details[data-filter-sheet]");
    await sheet.locator("> summary").click();
    await expect(sheet).toHaveAttribute("open", "");
    await expect(page.locator("#dir-filters [data-filter-submit]")).toHaveText("Close");
  });

  test("the sheet is modal: Escape closes it and focus returns to Filters", async ({ page }) => {
    await page.goto("/find-a-therapist");
    const sheet = page.locator("details[data-filter-sheet]");
    const summary = sheet.locator("> summary");
    await summary.click();
    await expect(page.locator("#dir-filters [data-close-filters]")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(sheet).not.toHaveAttribute("open", "");
    await expect(summary).toBeFocused();
  });

  test("an immediate tick after opening the sheet keeps its Show count", async ({ page }) => {
    await page.goto("/find-a-therapist");
    const sheet = page.locator("details[data-filter-sheet]");
    const ukcp = await optionCount(page, "reg", "UKCP");
    // Open and tick in the same browser task, before the deferred toggle event.
    await sheet.evaluate(async (el) => {
      const details = el as HTMLDetailsElement;
      const toggled = new Promise<void>((resolve) => details.addEventListener("toggle", () => resolve(), { once: true }));
      details.open = true;
      details.querySelector<HTMLInputElement>('input[name="reg"][value="UKCP"]')!.click();
      await toggled;
    });
    await expect(countLine(page)).toHaveText(`${ukcp} therapists`);
    const button = sheet.locator("[data-filter-submit]");
    await expect(button).toHaveText(`Show ${ukcp} therapists`);
    await button.click();
    await expect(sheet).not.toHaveAttribute("open", "");
    await sheet.locator("> summary").click();
    await expect(button).toHaveText("Close");
  });

  test("§10.2 Phone: tick UKCP in the sheet: the list follows behind, Show N therapists, then a UKCP chip and Clear all filters", async ({ page }) => {
    await page.goto("/find-a-therapist");
    const sheet = page.locator("details[data-filter-sheet]");
    await sheet.locator("> summary").click();
    const ukcp = await optionCount(page, "reg", "UKCP");
    await tick(page, "reg", "UKCP");
    await expect(sheet).toHaveAttribute("open", "");
    await expect(countLine(page)).toHaveText(`${ukcp} therapists`);
    const button = page.locator("#dir-filters [data-filter-submit]");
    await expect(button).toHaveText(`Show ${ukcp} therapists`);
    await button.click();
    await expect(sheet).not.toHaveAttribute("open", "");
    const chip = page.getByRole("button", { name: /UKCP/ }).or(page.getByRole("link", { name: /UKCP/ })).filter({ hasText: "UK Council for Psychotherapy (UKCP) ×" });
    await expect(chip).toBeVisible();
    await expect(page.getByRole("link", { name: "Clear all filters" }).filter({ visible: true }).first()).toBeVisible();
    await chip.click();
    await page.waitForURL((u) => !u.searchParams.has("reg"));
    await expect(page.getByText("UK Council for Psychotherapy (UKCP) ×")).toHaveCount(0);
  });
});

test.describe("§8 the address bar", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("§10.2 ✕ in the box: the search and its area go, the ticks stay", async ({ page }) => {
    await open(page, "London");
    await tick(page, "reg", "UKCP");
    await page.getByRole("link", { name: "Clear search" }).click();
    await page.waitForURL((u) => !u.searchParams.has("q"));
    const url = new URL(page.url());
    expect(url.searchParams.getAll("reg")).toEqual(["UKCP"]);
    for (const k of ["bounds", "lat", "lng", "near", "radius"]) expect(url.searchParams.has(k), `${k} goes with the search`).toBe(false);
    await expect(box(page)).toHaveValue("");
  });

  test("§10.2 Back after two ticks undoes one tick at a time", async ({ page }) => {
    await page.goto("/find-a-therapist");
    const none = await lineText(page);
    await tick(page, "reg", "UKCP");
    const one = await lineText(page);
    await tick(page, "reg", "BACP");
    await page.goBack();
    await expect(countLine(page)).toHaveText(one);
    expect(new URL(page.url()).searchParams.getAll("reg")).toEqual(["UKCP"]);
    await page.goBack();
    await expect(countLine(page)).toHaveText(none);
  });

  test("§10.2 Back after a typed search returns to the search before, with its ticks", async ({ page }) => {
    await open(page, "London");
    await tick(page, "reg", "UKCP");
    const before = await lineText(page);
    await box(page).fill("Cambridge");
    await Promise.all([page.waitForURL(/[?&]q=Cambridge/), box(page).press("Enter")]);
    // A newly typed search keeps the ticks.
    expect(new URL(page.url()).searchParams.getAll("reg")).toEqual(["UKCP"]);
    await page.goBack();
    await page.waitForURL(/[?&]q=London/);
    await expect(countLine(page)).toHaveText(before);
    expect(new URL(page.url()).searchParams.getAll("reg")).toEqual(["UKCP"]);
  });

  test("§10.2 (empty): every listed therapist, shuffled once per visit, steady through a tick, Back and reload", async ({ page }) => {
    await page.goto("/find-a-therapist");
    await expect(countLine(page)).toHaveText(/^\d+ therapists$/);
    const n = Number((await lineText(page)).match(/^\d+/)![0]);
    await expect(rows(page)).toHaveCount(Math.min(n, 500));
    const order = await names(page);
    await page.reload();
    expect(await names(page)).toEqual(order);
    await tick(page, "reg", "UKCP");
    await page.goBack();
    await expect(countLine(page)).toHaveText(`${n} therapists`);
    expect(await names(page)).toEqual(order);
  });

  test("§10.2 Reload a ticked topic search: the same result, the same order", async ({ page }) => {
    await open(page, "couples");
    await tick(page, "reg", "UKCP");
    const before = { line: await lineText(page), rows: await names(page) };
    await page.reload();
    expect({ line: await lineText(page), rows: await names(page) }).toEqual(before);
  });
});
