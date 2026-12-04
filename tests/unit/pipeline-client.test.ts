import { afterEach, describe, expect, it, vi } from "vitest";

import { buildWorkDir, isPipelineConfigured, tidyValidatorOutput } from "../../src/services/pipeline-client.js";

// The app's side of the boundary with the pipeline container. The parts worth
// testing here are the pure ones: what a build directory resolves to (it becomes
// a path), whether the feature is dormant, and what the office is shown when the
// validator refuses their contents.
//
// The wire itself is proved by driving the real service — see the commit; a mock
// of our own fetch would only assert that we call the thing we wrote.

function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const before: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    before[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const CONFIGURED = {
  PIPELINE_URL: "http://harbour-pipeline:8099",
  PIPELINE_TOKEN: "a-token",
  PIPELINE_WORK_DIR: "/data/pipeline",
};

afterEach(() => vi.restoreAllMocks());

describe("whether the pipeline is available at all", () => {
  it("is dormant with nothing configured", () => {
    withEnv({ PIPELINE_URL: undefined, PIPELINE_TOKEN: undefined, PIPELINE_WORK_DIR: undefined }, () => {
      expect(isPipelineConfigured()).toBe(false);
    });
  });

  it("is dormant with only some of it configured", () => {
    // 🛑 All three or nothing. A URL without a token would fail at the first
    // request with a 401 the office cannot act on; the screen should say the
    // feature is not set up instead.
    withEnv({ ...CONFIGURED, PIPELINE_TOKEN: undefined }, () => expect(isPipelineConfigured()).toBe(false));
    withEnv({ ...CONFIGURED, PIPELINE_WORK_DIR: undefined }, () => expect(isPipelineConfigured()).toBe(false));
    withEnv({ ...CONFIGURED, PIPELINE_URL: undefined }, () => expect(isPipelineConfigured()).toBe(false));
  });

  it("is live with all three set", () => {
    withEnv(CONFIGURED, () => expect(isPipelineConfigured()).toBe(true));
  });
});

describe("the build's working directory", () => {
  it("hangs off the configured root", () => {
    withEnv(CONFIGURED, () => {
      expect(buildWorkDir("b7e2f0c4-3a11-4f5e-9c00-1d2e3f405060")).toBe("/data/pipeline/b7e2f0c4-3a11-4f5e-9c00-1d2e3f405060");
    });
  });

  it("tolerates a trailing slash on the root", () => {
    withEnv({ ...CONFIGURED, PIPELINE_WORK_DIR: "/data/pipeline/" }, () => {
      expect(buildWorkDir("abc")).toBe("/data/pipeline/abc");
    });
  });

  it("refuses an id that would traverse out of the root", () => {
    // The id is ours (a uuid), but it becomes a path — so it is validated here
    // rather than trusted, in case a future caller passes something else.
    withEnv(CONFIGURED, () => {
      for (const bad of ["..", "../etc", "a/b", "", "a b", "-lead"]) {
        expect(() => buildWorkDir(bad), `"${bad}" should be refused`).toThrow(/Bad build id/);
      }
    });
  });

  it("refuses when the pipeline is not configured, rather than inventing a path", () => {
    withEnv({ ...CONFIGURED, PIPELINE_WORK_DIR: undefined }, () => {
      expect(() => buildWorkDir("abc")).toThrow(/not configured/);
    });
  });
});

describe("what the office is shown when their contents are refused", () => {
  // 🛑 The input here is REAL — copied from an actual 400 returned by the route
  // while driving a book review with no book_title through the running service,
  // not written to match the implementation.
  const REAL_VALIDATOR_OUTPUT =
    'ERROR: /work/ca2bcace-6941-4ba6-a3fa-533fabea5d78/output/37.2/toc.candidate.json: article[17]: book review missing "book_title"\n\n1 error(s) found';

  it("keeps the validator's own words", () => {
    expect(tidyValidatorOutput(REAL_VALIDATOR_OUTPUT)).toContain('article[17]: book review missing "book_title"');
  });

  it("drops the path inside the other container", () => {
    const tidied = tidyValidatorOutput(REAL_VALIDATOR_OUTPUT);
    expect(tidied).not.toContain("/work/");
    expect(tidied).not.toContain("toc.candidate.json");
    expect(tidied).not.toContain("ERROR:");
  });

  it("keeps the count, which tells them whether there is more to fix", () => {
    expect(tidyValidatorOutput(REAL_VALIDATOR_OUTPUT)).toContain("1 error(s) found");
  });

  it("handles several errors, one per line", () => {
    const many =
      'ERROR: /work/x/output/37.2/toc.json: article[3]: missing "section"\n' +
      'ERROR: /work/x/output/37.2/toc.json: article[4]: pdf_page_start (9) > pdf_page_end (2)\n\n2 error(s) found';
    const lines = tidyValidatorOutput(many).split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('article[3]: missing "section"');
    expect(lines[1]).toBe("article[4]: pdf_page_start (9) > pdf_page_end (2)");
  });

  it("is empty for nothing, so the caller falls back to its own wording", () => {
    expect(tidyValidatorOutput(undefined)).toBe("");
    expect(tidyValidatorOutput("")).toBe("");
  });
});
