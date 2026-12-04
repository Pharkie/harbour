import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// ONE EXACT BUN in the production image and every workflow that installs it.
// A floating tag shipped whatever Bun was newest on the day of the release, and
// this project has had a fault that only Bun showed (Stripe webhook
// signatures). Bump them together, in one PR.

const ROOT = process.cwd();
const BUMP = "Bump the Dockerfile's `oven/bun:<v>-alpine` and every workflow's `bun-version` (and `npm install -g bun@<v>`) together, in one PR.";

function imageBun(): string {
  const m = /^FROM oven\/bun:([^\s]+)-alpine\b/m.exec(readFileSync(join(ROOT, "Dockerfile"), "utf8"));
  expect(m, "the Dockerfile's base is no longer oven/bun:<version>-alpine").not.toBeNull();
  return m![1]!;
}

describe("the Bun version", () => {
  it("is one exact version in the production image", () => {
    expect(imageBun()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("is the same version in every workflow that installs Bun", () => {
    const pin = imageBun();
    const dir = join(ROOT, ".github/workflows");
    const found: string[] = [];
    for (const f of readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
      const text = readFileSync(join(dir, f), "utf8");
      const setups = text.split("oven-sh/setup-bun@").length - 1;
      const versions = [...text.matchAll(/^\s*bun-version:\s*(\S+)\s*$/gm)].map((m) => m[1]!);
      expect(versions.length, `${f}: a setup-bun step without bun-version floats to latest`).toBe(setups);
      // A job that cannot run setup-bun (the daily browser job, in Playwright's
      // image) installs it from npm, pinned the same way.
      versions.push(...[...text.matchAll(/npm install -g [^\n]*\bbun@(\S+)/g)].map((m) => m[1]!));
      for (const v of versions) {
        expect(v, `${f} installs Bun ${v} but the image ships ${pin}. ${BUMP}`).toBe(pin);
        found.push(f);
      }
    }
    expect(found.length, "no workflow installs Bun; has setup-bun moved?").toBeGreaterThan(0);
  });
});
