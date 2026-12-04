import type { Browser, BrowserContext, BrowserContextOptions, Page, PageScreenshotOptions } from "@playwright/test";

/**
 * Phone and tablet shots with a finger, not a mouse. Used by every shot script
 * in scripts/dev/ that takes a width under TOUCH_BELOW.
 *
 * The website sizes some parts by pointer, not by width: `.pm-control` is 44px
 * under `pointer: coarse` and its drawn size under `pointer: fine`
 * (src/styles/global.css). A plain Playwright viewport is `pointer: fine` at
 * any width, so a phone shot taken in one shows a mouse's sizes.
 *
 * - `hasTouch` alone gives `pointer: coarse` and no hover. `isMobile` is left
 *   off: it zooms a page that overflows sideways out to fit, which hides the
 *   sideways-scroll bug a phone shot is there to catch.
 * - 🛑 A `fullPage` SCREENSHOT DROPS CHROMIUM'S TOUCH EMULATION MID-CAPTURE:
 *   `matchMedia("(pointer: coarse)")` is true before one and false after it, so
 *   the page lays out again for a mouse and the image shows that. `shoot()`
 *   takes a full page by making the viewport as tall as the document and
 *   shooting the viewport. A `position: sticky` part then sits where it would
 *   in a fullPage shot (memory: dialogs-were-unshootable), no worse.
 * - Every touch shot checks the pointer is coarse before and after the
 *   capture, and throws if not, so a Playwright upgrade that changes either
 *   behaviour fails the shoot instead of photographing a mouse.
 */

/** Phones and a tablet held upright. 1024 and up is shot with a mouse. */
export const TOUCH_BELOW = 1024;

export const isTouchWidth = (width: number): boolean => width < TOUCH_BELOW;

const touchContexts = new WeakSet<BrowserContext>();

/** `browser.newContext(options)`, with touch at a phone or tablet width (or as
 *  `touch` says). */
export async function shotContext(
  browser: Browser,
  options: BrowserContextOptions & { viewport: { width: number; height: number } },
  touch: boolean = isTouchWidth(options.viewport.width),
): Promise<BrowserContext> {
  const ctx = await browser.newContext({ ...options, hasTouch: touch });
  if (touch) touchContexts.add(ctx);
  return ctx;
}

export const isTouchPage = (page: Page): boolean => touchContexts.has(page.context());

/** Throws unless the page's pointer is what its context was made for. */
export async function assertPointer(page: Page, label = page.url()): Promise<void> {
  const touch = isTouchPage(page);
  const coarse = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
  if (coarse !== touch) {
    throw new Error(`${label}: expected pointer: ${touch ? "coarse" : "fine"}, got ${coarse ? "coarse" : "fine"}`);
  }
}

/** `page.screenshot(options)`, keeping a touch page coarse: a full page is
 *  shot as a viewport as tall as the document, then the viewport is put back. */
export async function shoot(page: Page, options: PageScreenshotOptions & { path: string }): Promise<void> {
  if (!isTouchPage(page)) {
    await page.screenshot(options);
    return;
  }
  const { fullPage, ...rest } = options;
  await assertPointer(page, options.path);
  const view = page.viewportSize()!;
  if (fullPage) {
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    if (height > view.height) {
      await page.setViewportSize({ width: view.width, height });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    }
  }
  await page.screenshot(rest);
  await assertPointer(page, options.path);
  if (fullPage) await page.setViewportSize(view);
}
