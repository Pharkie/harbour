import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { MAX_TEST_RECIPIENTS, isTestEmail, normaliseTestRecipients } from "../../src/lib/test-recipients.js";

// STRUCTURAL GUARANTEE: the admin has ONE send-a-test control,
// src/admin/SendTestTo.tsx. Campaigns and System emails are two tabs of the
// same section, and they ask the same question the same way: you by default,
// a member type-ahead, a free-typed address.
//
// A convention does not hold that, because writing an <input> is easier than
// finding the component. These greps make it an enforced invariant.
//
// Adding a send-a-test to a third screen? Render <SendTestTo> and pass your own
// `onSend`. What gets SENT is the caller's business — a campaign posts its
// composed blocks, a system email posts a rendered template — and that is
// exactly why the action is a prop and not part of the shared control.

const SRC = fileURLToPath(new URL("../../src", import.meta.url));

/** The one file allowed to draw a send-a-test control. */
const OWNER = "admin/SendTestTo.tsx";

/** The screens that must be using it. Named, so deleting a usage is red rather
 *  than quietly reducing this to a test that one file imports itself.
 *
 *  🛑 `SystemEmailPage.tsx`, NOT `SystemEmails.tsx`: the tab is an index and a
 *  page per template, and the send-a-test sits with the template rather than
 *  beside a list of forty. Naming the files is the point: the answer to a red
 *  here is to check whether the control MOVED, not to widen the list until
 *  nothing can fail. */
const USERS = ["admin/CampaignEditor.tsx", "admin/SystemEmailPage.tsx"];

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx|astro)$/.test(name)) out.push(p);
  }
  return out;
}

const FILES = walk(SRC).map((p) => ({
  rel: relative(SRC, p).split(sep).join("/"),
  src: readFileSync(p, "utf8"),
}));

const fileFor = (rel: string) => {
  const f = FILES.find((x) => x.rel === rel);
  expect(f, `${rel} is missing`).toBeTruthy();
  return f!;
};

describe("send-a-test chokepoint", () => {
  it.each(USERS)("%s renders the shared SendTestTo", (rel) => {
    const { src } = fileFor(rel);
    expect(src).toMatch(/import\s*\{[^}]*\bSendTestTo\b[^}]*\}\s*from\s*["']\.\/SendTestTo["']/);
    expect(src).toMatch(/<SendTestTo[\s/>]/);
  });

  it("only SendTestTo draws the recipient picker", () => {
    // Its own placeholder and aria-label. A hand-rolled copy is almost always a
    // paste of the markup, which brings these strings with it; a copy that
    // reworded them still trips the endpoint guard below.
    for (const needle of ["+ Add a recipient…", "Add a member or email to the test"]) {
      const owners = FILES.filter((f) => f.src.includes(needle)).map((f) => f.rel);
      expect(owners, `"${needle}" should live only in ${OWNER}`).toEqual([OWNER]);
    }
  });

  it("every admin screen that POSTs a test send uses the shared control", () => {
    // The drift shape: a new screen wires up a /test endpoint and draws its own
    // recipient input beside it. Matching on the ENDPOINT rather than on any
    // input is what makes this catch the copy nobody names "SendTestTo".
    const callsTestEndpoint = /fetch\(\s*[`"'][^`"']*\/test[`"']/;
    const offenders = FILES.filter(
      (f) => f.rel.startsWith("admin/") && f.rel !== OWNER && callsTestEndpoint.test(f.src) && !/<SendTestTo[\s/>]/.test(f.src),
    ).map((f) => f.rel);
    expect(offenders).toEqual([]);
  });

  it("the shared control does not own the send", () => {
    // The picker is shared; the send is not. If this file ever grows a fetch,
    // one screen's endpoint has been baked into the control both screens use —
    // which is how a shared component turns back into two.
    expect(fileFor(OWNER).src).not.toMatch(/\bfetch\(/);
  });

  it("both screens send to the picked LIST, not a single address", () => {
    // The picker holds several recipients, so a caller posting `to:` is sending
    // to one of them and silently dropping the rest. Both endpoints take
    // `toEmails`, validated by lib/test-recipients.ts.
    for (const rel of USERS) {
      expect(fileFor(rel).src, `${rel} should post toEmails`).toMatch(/toEmails/);
    }
  });
});

// The rule the picker and both services now share, instead of a regex copied
// into three files.
describe("test recipients", () => {
  it("trims, lowercases and de-dupes", () => {
    expect(normaliseTestRecipients([" Alan@Example.org ", "alan@example.org"])).toEqual(["alan@example.org"]);
  });

  it("drops anything that isn't an address", () => {
    expect(normaliseTestRecipients(["alan@example.org", "not-an-email", "", "also@bad"])).toEqual(["alan@example.org"]);
    expect(isTestEmail("alan@example.org")).toBe(true);
    expect(isTestEmail("alan@example")).toBe(false);
  });

  it("caps the list — a test is an inbox check, not a broadcast", () => {
    const many = Array.from({ length: MAX_TEST_RECIPIENTS + 5 }, (_, i) => `person${i}@example.org`);
    expect(normaliseTestRecipients(many)).toHaveLength(MAX_TEST_RECIPIENTS);
  });

  it("returns [] when nothing survives, so callers can fall back to the acting admin", () => {
    expect(normaliseTestRecipients(["nope", " "])).toEqual([]);
  });
});
