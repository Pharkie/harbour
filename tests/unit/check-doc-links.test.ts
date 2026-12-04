import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  checkDocLinks,
  extractTargets,
  fileAnchors,
  headingToAnchor,
  realFilesystem,
  trackedMarkdown,
} from "../../scripts/lib/check-doc-links";

// The doc-link checker is the pre-commit hook's third gate, written in
// TypeScript for speed: a checker that forks a process per line takes over 30
// minutes under the repo's normal parallel-session load.
//
// These tests pin the rules as they are rather than an idea of what they ought
// to be. The expectations below are the output of the bash original
// (`scripts/lib/check-doc-links.sh` in git history) over the same fixture
// tree, which this implementation matches line for line, error ordering
// included.
//
// Several of them therefore pin behaviour that is arguably WRONG — headings
// inside fenced code blocks still yield anchors, non-.md targets go unchecked,
// the anchor algorithm is not GitHub's. Those are inherited gaps, flagged in the
// source. Changing one should fail this file, which is the point: it should be a
// deliberate commit, not a silent side effect of a refactor.

const FIXTURE_FILES: Record<string, string> = {
  "README.md": [
    "# Root Doc",
    "",
    "Good link: [spec](docs/spec.md)",
    "Broken link: [gone](docs/missing.md)",
    "Anchor good: [sec](docs/spec.md#the-heading)",
    "Anchor bad: [sec](docs/spec.md#no-such-heading)",
    "Self anchor good: [self](#root-doc)",
    "Self anchor bad: [self](#nope)",
    "External: [ext](https://example.com/x.md)",
    "Mailto: [m](mailto:a@example.com)",
    "Image: [img](docs/pic.png)",
    "Non-md target: [code](scripts/thing.ts)",
    "Non-md broken: [code](scripts/nope.sh)",
    "Two on one line: [a](docs/spec.md) and [b](docs/missing.md)",
    'Link with title: [t](docs/spec.md "Title")',
    "Relative up: [up](./docs/spec.md)",
    "Dot-dot: [dd](docs/../docs/spec.md)",
    "Empty target: [e]()",
  ].join("\n"),

  "docs/spec.md": [
    "# Spec",
    "",
    "## The Heading",
    "",
    "Link back: [root](../README.md)",
    "Broken sibling: [x](sub/absent.md)",
    "",
    "```",
    "# Fenced Heading Inside Code",
    "Broken inside fence: [f](totally/missing.md)",
    "```",
    "",
    "After fence broken: [g](another/missing.md)",
  ].join("\n"),

  "docs/sub/child.md": ["# Child", "", "Broken up: [bad](../../nope.md)"].join("\n"),
};

const fixtureRoot = mkdtempSync(join(tmpdir(), "doclinks-"));
for (const [relative, content] of Object.entries(FIXTURE_FILES)) {
  const absolute = join(fixtureRoot, relative);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
}
// Real files so the non-.md and image cases are exercised against a real
// filesystem rather than a stub that always answers "exists".
mkdirSync(join(fixtureRoot, "scripts"), { recursive: true });
writeFileSync(join(fixtureRoot, "scripts/thing.ts"), "");
writeFileSync(join(fixtureRoot, "docs/pic.png"), "");

afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }));

const run = () => checkDocLinks(fixtureRoot, Object.keys(FIXTURE_FILES), realFilesystem);
const asLines = () => run().map((e) => `${e.file}:${e.line} — ${e.message}`);

describe("headingToAnchor", () => {
  it("lowercases and hyphenates", () => {
    expect(headingToAnchor("## The Heading")).toBe("the-heading");
  });

  it("strips punctuation outside [a-z0-9 _-]", () => {
    expect(headingToAnchor("### Punctuated: Heading!")).toBe("punctuated-heading");
  });

  it("keeps underscores and existing hyphens", () => {
    expect(headingToAnchor("# snake_case and kebab-case")).toBe("snake_case-and-kebab-case");
  });

  it("drops non-ASCII, which is where it diverges from GitHub", () => {
    // GitHub would keep the emoji and produce a different id. Pinned because
    // docs/ links to headings written this way.
    expect(headingToAnchor("## 🛑 Flagged Heading")).toBe("-flagged-heading");
  });
});

describe("fileAnchors", () => {
  it("collects h1 through h6 and nothing deeper", () => {
    const anchors = fileAnchors(["# One", "###### Six", "####### Seven", "Not A Heading"].join("\n"));
    expect([...anchors].sort()).toEqual(["one", "six"]);
  });

  it("requires a space after the hashes", () => {
    expect([...fileAnchors("#NoSpace")]).toEqual([]);
  });
});

describe("extractTargets", () => {
  it("finds every link on one line", () => {
    expect(extractTargets("[a](one.md) and [b](two.md)")).toEqual(["one.md", "two.md"]);
  });

  it("cannot span a closing paren, so a title is captured raw", () => {
    expect(extractTargets('[t](docs/spec.md "Title")')).toEqual(['docs/spec.md "Title"']);
  });
});

describe("checkDocLinks", () => {
  it("reports every broken link and anchor, by file and line", () => {
    expect(asLines()).toEqual([
      "README.md:4 — broken link to 'docs/missing.md' (file not found)",
      "README.md:6 — broken anchor '#no-such-heading' in 'spec.md'",
      "README.md:8 — broken anchor '#nope' in 'README.md'",
      "README.md:14 — broken link to 'docs/missing.md' (file not found)",
      "docs/spec.md:6 — broken link to 'sub/absent.md' (file not found)",
      "docs/spec.md:13 — broken link to 'another/missing.md' (file not found)",
      "docs/sub/child.md:3 — broken link to '../../nope.md' (file not found)",
    ]);
  });

  it("resolves links relative to the linking file, not the repo root", () => {
    // docs/sub/child.md links to ../../nope.md — reported against the repo root,
    // so the path is joined to the file's own directory first.
    expect(asLines()).toContain("docs/sub/child.md:3 — broken link to '../../nope.md' (file not found)");
  });

  it("ignores links inside a fenced code block", () => {
    expect(asLines().some((l) => l.includes("totally/missing.md"))).toBe(false);
  });

  it("resumes checking after the fence closes", () => {
    expect(asLines()).toContain("docs/spec.md:13 — broken link to 'another/missing.md' (file not found)");
  });

  it("skips external, mailto and image targets", () => {
    const lines = asLines().join("\n");
    expect(lines).not.toContain("example.com");
    expect(lines).not.toContain("mailto");
    expect(lines).not.toContain("pic.png");
  });

  it("does not check non-markdown targets, even missing ones", () => {
    // An inherited gap, not a feature: scripts/nope.sh does not exist and is
    // still not reported. Widening this is its own change.
    expect(asLines().some((l) => l.includes("nope.sh"))).toBe(false);
  });

  it("normalises . and .. inside a target before testing existence", () => {
    const lines = asLines().join("\n");
    expect(lines).not.toContain("./docs/spec.md");
    expect(lines).not.toContain("docs/../docs/spec.md");
  });

  it("checks an anchor-only link against the linking file itself", () => {
    expect(asLines()).toContain("README.md:8 — broken anchor '#nope' in 'README.md'");
    expect(asLines().some((l) => l.includes("#root-doc"))).toBe(false);
  });
});

// The repository's own links are checked by the gate's "doc links" step and
// the pre-commit hook (scripts/lib/check-doc-links.ts); this holds the speed
// that lets the hook run it.
describe("the real repository", () => {
  it("finishes fast enough to sit in a pre-commit hook", () => {
    // A whole-repo pass takes milliseconds; a process per line would take over
    // 30 minutes under a dozen concurrent sessions. Threshold set loosely so a
    // busy CI runner does not flake it, but low enough that per-line process
    // spawning fails here.
    const repoRoot = join(import.meta.dirname, "../..");
    const files = trackedMarkdown(repoRoot);
    const started = performance.now();
    checkDocLinks(repoRoot, files);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});
