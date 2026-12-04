import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { chromium, E2E_LAUNCH_ARGS, PLAYWRIGHT_HEADLESS_BLINK_SETTINGS, SHOT_CSS } from "../../scripts/lib/shot-chrome";

/**
 * scripts/lib/shot-chrome.ts takes the scrollbar gutter out of the harness's
 * browser: shots by CSS, the e2e suite by a launch flag. This pins the flag,
 * what a browser cannot show on the Mac, and the one import a scratch script
 * copies.
 */

const ROOT = join(import.meta.dirname, "..", "..");

/** Every `--blink-settings=` value Playwright passes Chromium itself, read from
 *  the installed playwright-core rather than typed from memory. */
function playwrightBlinkSettings(): Set<string> {
  const lib = join(dirname(createRequire(import.meta.url).resolve("playwright-core/package.json")), "lib");
  const found = new Set<string>();
  for (const file of readdirSync(lib, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".js") || file.startsWith("vite")) continue;
    for (const m of readFileSync(join(lib, file), "utf8").matchAll(/"--blink-settings=([^"]+)"/g)) found.add(m[1]!);
  }
  return found;
}

describe("the e2e launch flag", () => {
  it("repeats Playwright's own headless --blink-settings, because Chromium keeps only the last", () => {
    // On the Mac the hover and pointer settings change nothing (it has a
    // mouse); on a runner with no input devices, dropping them turns
    // `(hover: hover)` and `(pointer: fine)` off and hover-only UI with them.
    expect(
      [...playwrightBlinkSettings()],
      "Playwright's headless --blink-settings changed: copy them into PLAYWRIGHT_HEADLESS_BLINK_SETTINGS in scripts/lib/shot-chrome.ts",
    ).toEqual([PLAYWRIGHT_HEADLESS_BLINK_SETTINGS]);
    expect(E2E_LAUNCH_ARGS).toEqual([`--blink-settings=${PLAYWRIGHT_HEADLESS_BLINK_SETTINGS},forceAndroidOverlayScrollbar=true`]);
  });

  it("is what playwright.config.ts launches every project with", () => {
    const config = readFileSync(join(ROOT, "playwright.config.ts"), "utf8")
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
      .join("\n");
    expect(config).toContain("import { E2E_LAUNCH_ARGS } from './scripts/lib/shot-chrome.js';");
    expect(config).toContain("launchOptions: { args: [...E2E_LAUNCH_ARGS] },");
    // In the top-level `use`, which both projects inherit: a project that set
    // its own launchOptions would replace it.
    expect(config.match(/launchOptions/g)).toHaveLength(1);
  });
});

describe("shots", () => {
  it("give the root's scrollbar, and so its gutter, no width", () => {
    expect(SHOT_CSS).toContain("html { scrollbar-width: none !important; }");
  });

  it("can take chromium from shot-chrome.ts, so a scratch script imports nothing by bare name", () => {
    expect(typeof chromium.launch).toBe("function");
  });
});
