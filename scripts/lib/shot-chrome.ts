import type { BrowserContext } from "@playwright/test";

/**
 * What the harness's browser shows that a member's does not. Used by
 * scripts/dev/screenshots.ts and the guide and review shot scripts beside it,
 * by a builder's one-off review script, and by playwright.config.ts.
 *
 * 🛑 A SCRIPT OUTSIDE THE WORKTREE TAKES `chromium` FROM HERE. A review script
 * in the session scratchpad that imports `@playwright/test` by name finds no
 * node_modules above it, so Bun fetches Playwright into its global cache: a
 * different playwright-core, whose browser is not installed, failing at
 * `chromium.launch()` with "Executable doesn't exist". This file's own import
 * resolves inside the worktree, so the one line such a script copies is
 *
 *   import { chromium, hideShotChrome } from "<wt>/scripts/lib/shot-chrome.ts";
 *
 * - The Astro dev toolbar. It floats over the foot of the page, lands on a
 *   heading as often as not, and eats clicks (docs/conventions.md, "HIDE
 *   `astro-dev-toolbar` BEFORE YOU CLICK").
 * - The scrollbar's gutter. `html { scrollbar-gutter: stable }`
 *   (src/styles/global.css) reserves it on every page, and headless Chromium
 *   lays out classic scrollbars: Playwright's `--hide-scrollbars` hides the bar
 *   but not the gutter, so a page in a plain viewport (no `isMobile`) is laid
 *   out 15px narrower than it names (375 as 360, 1280 as 1265) while
 *   `documentElement.clientWidth` reports the full width. Shots carried a
 *   blank strip down the right edge, and specs measured a page no member on
 *   macOS or iOS, with overlay scrollbars, ever sees. Removed in the harness
 *   only, so the page members get is unchanged:
 *   - shots, by `SHOT_CSS`: `scrollbar-width: none` gives the bar, and so its
 *     gutter, no width;
 *   - the e2e suite, by `E2E_LAUNCH_ARGS`, a launch flag, because one line in
 *     playwright.config.ts then reaches every context, `browser.newContext()`
 *     in a spec included, where an init script would need each spec to opt in.
 */
export { chromium } from "@playwright/test";
/** Phone and tablet widths shoot with a finger: scripts/lib/touch-shot.ts. */
export { assertPointer, isTouchWidth, shoot, shotContext } from "./touch-shot.js";
export type { Browser, BrowserContext, Locator, Page } from "@playwright/test";

export const SHOT_CSS = "astro-dev-toolbar { display: none !important; } html { scrollbar-width: none !important; }";

/**
 * Overlay scrollbars, which reserve no gutter, as `isMobile` emulation already
 * gets. 🛑 CHROMIUM KEEPS ONLY THE LAST `--blink-settings`, and Playwright
 * passes its own in headless (a mouse: hover, fine pointer), so this repeats
 * Playwright's before adding ours; tests/unit/shot-chrome.test.ts fails when a
 * Playwright upgrade changes them.
 */
export const PLAYWRIGHT_HEADLESS_BLINK_SETTINGS =
  "primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4";
export const E2E_LAUNCH_ARGS: readonly string[] = [
  `--blink-settings=${PLAYWRIGHT_HEADLESS_BLINK_SETTINGS},forceAndroidOverlayScrollbar=true`,
];

/** For the guide shots, which type into fields: no blinking caret caught mid-blink. */
export const NO_CARET_CSS = "*, *::before, *::after { caret-color: transparent !important; }";

/** Inject SHOT_CSS (and `extraCss`) into every page the context opens, before
 *  the first click as well as before the shot. */
export async function hideShotChrome(ctx: BrowserContext, extraCss = ""): Promise<void> {
  await ctx.addInitScript((css: string) => {
    const add = () => {
      const style = document.createElement("style");
      style.textContent = css;
      document.head.append(style);
    };
    if (document.head) add();
    else document.addEventListener("DOMContentLoaded", add);
  }, `${SHOT_CSS} ${extraCss}`.trim());
}
