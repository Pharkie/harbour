import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// `if (!somePromise)` is ALWAYS FALSE, and TypeScript does not complain about it.
//
// isZoomConfigured and isMailchimpConfigured are async: their credentials live
// in the database, so the office can set them in Settings → Add-ons. Typecheck
// catches the plain `if (x())` forms — ts(2801), "this condition will always
// return true" — and says NOTHING about the negated ones, which are the
// dangerous shape: the guard silently stops firing and the code runs on as
// though the integration were configured. This makes one a test failure
// rather than a silent behaviour change.

const SRC = join(process.cwd(), "src");
const FILES = [
  "services/mailchimp.ts",
  "services/mailchimp-sync.ts",
  "services/zoom.ts",
  "services/event-zoom.ts",
  "services/extensions.ts",
];

/** Async predicates that MUST be awaited at every call site. */
const ASYNC_PREDICATES = ["isZoomConfigured", "isMailchimpConfigured", "extensionLive", "zoomLive"];

describe("async configuration guards are awaited", () => {
  const bodies = FILES.map((f) => [f, readFileSync(join(SRC, f), "utf8")] as const);

  it("reads the files it claims to check (guards the guard)", () => {
    for (const [f, body] of bodies) expect(body.length, f).toBeGreaterThan(200);
    // …and the predicates are actually present, or this passes by checking nothing.
    const all = bodies.map(([, b]) => b).join("\n");
    for (const p of ASYNC_PREDICATES) expect(all, `${p} should appear somewhere`).toContain(p);
  });

  it("never calls one without awaiting it", () => {
    const offenders: string[] = [];
    for (const [file, body] of bodies) {
      body.split("\n").forEach((line, i) => {
        // Neither a comment nor the declaration itself is a call site.
        const code = line.trim();
        if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*")) return;
        if (/export (?:const|async function)/.test(line)) return;
        for (const p of ASYNC_PREDICATES) {
          if (line.includes(`${p}(`) && !line.includes(`await ${p}(`)) {
            offenders.push(`${file}:${i + 1}  ${line.trim()}`);
          }
        }
      });
    }
    expect(
      offenders,
      `These call an async predicate without awaiting it. \`if (!promise)\` is always false, ` +
        `so the guard never fires and the code runs as though the integration were ` +
        `configured — and TypeScript does not flag the negated form:\n${offenders.join("\n")}`,
    ).toEqual([]);
  });
});
